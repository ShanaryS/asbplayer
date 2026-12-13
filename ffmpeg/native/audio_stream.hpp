#ifndef ASB_AUDIO_STREAM_HPP
#define ASB_AUDIO_STREAM_HPP

#include "diagnostics.hpp"
#include "error.hpp"
#include "host_io.hpp"
#include "json.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <map>
#include <memory>
#include <string>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/avutil.h>
#include <libavutil/opt.h>
#include <libavutil/samplefmt.h>
#include <libswresample/swresample.h>
}

namespace asb::detail {

inline int prepare_frame(AVFrame* frame, AVCodecContext* encoder, int samples) {
    av_frame_unref(frame);
    frame->format = encoder->sample_fmt;
    frame->sample_rate = encoder->sample_rate;
    frame->nb_samples = samples;
    const int result = av_channel_layout_copy(&frame->ch_layout, &encoder->ch_layout);
    return result < 0 ? result : av_frame_get_buffer(frame, 0);
}

inline bool is_playback_video(const AVStream* stream) {
    return stream->codecpar->codec_type == AVMEDIA_TYPE_VIDEO &&
           !(stream->disposition & AV_DISPOSITION_ATTACHED_PIC);
}

struct StreamOutputSink {
    uint32_t handle = 0;
    bool emit = true;
};

inline int write_stream_output(void* opaque, const uint8_t* buffer, int length) {
    auto* sink = static_cast<StreamOutputSink*>(opaque);
    if (!sink->emit) return length;
    return asb_write_output(sink->handle, buffer, length) == length ? length : AVERROR(EIO);
}

/**
 * Stateful, seekable, pull-based WebM/Opus audio transcoder.
 * Emits one ~2s WebM cluster per read_chunk() call, returning control to the worker event loop
 * between chunks so seeks preempt immediately.
 */
struct AudioStreamSession {
    static constexpr int sample_rate = 48000;
    static constexpr int opus_bit_rate = 96000;
    static constexpr int opus_compression_level = 4;
    static constexpr int output_channels = 2;
    static constexpr int64_t chunk_target_samples = 2LL * sample_rate;
    static constexpr double seek_preroll_seconds = 0.25;
    static constexpr int64_t maximum_silence_samples = 120LL * sample_rate;

    InputBuffer input_buffer{0};
    StreamOutputSink output_sink{};

    AVFormatContext* input = nullptr;
    AVIOContext* input_io = nullptr;
    AVStream* input_stream = nullptr;
    AVCodecContext* decoder = nullptr;
    AVCodecContext* encoder = nullptr;
    AVFormatContext* output = nullptr;
    SwrContext* resampler = nullptr;
    AVChannelLayout resampler_layout = {};
    AVSampleFormat resampler_format = AV_SAMPLE_FMT_NONE;
    int resampler_sample_rate = 0;
    AVAudioFifo* fifo = nullptr;
    AVFrame* decoded = nullptr;
    AVFrame* converted = nullptr;
    AVFrame* encoded = nullptr;
    AVPacket* packet = nullptr;
    AVPacket* encoded_packet = nullptr;

    int64_t origin = 0;
    double total_seconds = 0;
    int64_t written_samples = 0;
    int64_t max_written_samples = INT64_MAX;
    int64_t next_pts = 0;
    int64_t trim_before = 0;
    int64_t source_position = 0;
    int64_t last_written_dts = AV_NOPTS_VALUE;
    int64_t chunk_min_pts = AV_NOPTS_VALUE;
    int64_t chunk_max_end = AV_NOPTS_VALUE;
    bool source_position_known = false;
    bool has_pending_packet = false;
    bool eof = false;
    int64_t decoder_errors = 0;
    int64_t silence_samples = 0;
    int64_t trimmed_samples = 0;

    ~AudioStreamSession() {
        char message[256] = {};
        if (this->decoder_errors > 0) {
            std::snprintf(message, sizeof(message), "Tolerated %lld audio decoder errors",
                          static_cast<long long>(this->decoder_errors));
            runtime_diagnostic(DiagnosticLevel::warning, message);
        }
        if (this->silence_samples > 0 || this->trimmed_samples > 0) {
            std::snprintf(message, sizeof(message),
                          "Audio timeline at 48000 Hz: inserted %lld silence samples, trimmed %lld samples",
                          static_cast<long long>(this->silence_samples),
                          static_cast<long long>(this->trimmed_samples));
            runtime_diagnostic(DiagnosticLevel::trace, message);
        }
        close_output();
        av_packet_free(&this->encoded_packet);
        av_packet_free(&this->packet);
        av_frame_free(&this->encoded);
        av_frame_free(&this->converted);
        av_frame_free(&this->decoded);
        av_audio_fifo_free(this->fifo);
        swr_free(&this->resampler);
        av_channel_layout_uninit(&this->resampler_layout);
        avcodec_free_context(&this->encoder);
        avcodec_free_context(&this->decoder);
        if (this->input != nullptr) {
            this->input->pb = nullptr;
            avformat_close_input(&this->input);
        }
        if (this->input_io != nullptr) {
            av_freep(&this->input_io->buffer);
            avio_context_free(&this->input_io);
        }
    }

    static constexpr const char* mime_type() { return "audio/webm; codecs=\"opus\""; }

    void close_output() {
        if (this->output != nullptr) {
            if (this->output->pb != nullptr) {
                av_freep(&this->output->pb->buffer);
                avio_context_free(&this->output->pb);
            }
            avformat_free_context(this->output);
            this->output = nullptr;
        }
    }

    int open_input(int64_t size) {
        this->input_buffer = InputBuffer{size, 0};
        auto* io_buffer = static_cast<uint8_t*>(av_malloc(io_buffer_bytes));
        if (io_buffer == nullptr) return fail("Unable to allocate FFmpeg input buffer", AVERROR(ENOMEM));
        this->input_io =
            avio_alloc_context(io_buffer, io_buffer_bytes, 0, &this->input_buffer, read_input, nullptr, seek_input);
        if (this->input_io == nullptr) {
            av_free(io_buffer);
            return fail("Unable to create FFmpeg input context", AVERROR(ENOMEM));
        }
        this->input = avformat_alloc_context();
        if (this->input == nullptr) return fail("Unable to allocate FFmpeg input format", AVERROR(ENOMEM));
        this->input->pb = this->input_io;
        this->input->flags |= AVFMT_FLAG_CUSTOM_IO;
        const int result = avformat_open_input(&this->input, nullptr, nullptr, nullptr);
        return result < 0 ? fail("Could not open input", result) : 0;
    }

    int select_track(uint32_t track_index) {
        uint32_t audio_count = 0;
        for (unsigned int index = 0; index < this->input->nb_streams; ++index) {
            auto* stream = this->input->streams[index];
            if (stream->codecpar->codec_type == AVMEDIA_TYPE_AUDIO && audio_count++ == track_index) {
                this->input_stream = stream;
            } else {
                if (!is_playback_video(stream)) stream->discard = AVDISCARD_ALL;
                av_freep(&stream->codecpar->extradata);
                stream->codecpar->extradata_size = 0;
            }
        }
        if (this->input_stream == nullptr) return fail("The requested audio track does not exist", AVERROR(EINVAL));
        const int result = avformat_find_stream_info(this->input, nullptr);
        if (result < 0) return fail("Could not read input stream information", result);
        for (unsigned int index = 0; index < this->input->nb_streams; ++index) {
            auto* stream = this->input->streams[index];
            if (stream != this->input_stream) stream->discard = AVDISCARD_ALL;
        }
        return 0;
    }

    int open_decoder() {
        const auto* codec = avcodec_find_decoder(this->input_stream->codecpar->codec_id);
        if (codec == nullptr) return fail("The selected audio codec is not available", AVERROR_DECODER_NOT_FOUND);
        this->decoder = avcodec_alloc_context3(codec);
        if (this->decoder == nullptr) return fail("Unable to allocate the audio decoder", AVERROR(ENOMEM));
        int result = avcodec_parameters_to_context(this->decoder, this->input_stream->codecpar);
        if (result < 0) return fail("Could not configure audio decoder", result);
        this->decoder->pkt_timebase = this->input_stream->time_base;
        result = avcodec_open2(this->decoder, codec, nullptr);
        return result < 0 ? fail("Could not open audio decoder", result) : 0;
    }

    int open_encoder() {
        avcodec_free_context(&this->encoder);
        const auto* codec = avcodec_find_encoder_by_name("libopus");
        if (codec == nullptr) return fail("The audio encoder is not available", AVERROR_ENCODER_NOT_FOUND);
        this->encoder = avcodec_alloc_context3(codec);
        if (this->encoder == nullptr) return fail("Unable to allocate the audio encoder", AVERROR(ENOMEM));
        this->encoder->codec_type = AVMEDIA_TYPE_AUDIO;
        this->encoder->codec_id = AV_CODEC_ID_OPUS;
        this->encoder->sample_rate = sample_rate;
        this->encoder->sample_fmt = AV_SAMPLE_FMT_FLT;
        this->encoder->bit_rate = opus_bit_rate;
        this->encoder->compression_level = opus_compression_level;
        av_channel_layout_default(&this->encoder->ch_layout, output_channels);
        this->encoder->time_base = AVRational{1, sample_rate};
        this->encoder->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
        const int result = avcodec_open2(this->encoder, codec, nullptr);
        return result < 0 ? fail("Could not open audio encoder", result) : 0;
    }

    int open_output(bool emit_header) {
        close_output();
        int result = avformat_alloc_output_context2(&this->output, nullptr, "webm", nullptr);
        if (result < 0 || this->output == nullptr) {
            return fail("Could not create audio output", result < 0 ? result : AVERROR(ENOMEM));
        }
        auto* output_stream = avformat_new_stream(this->output, nullptr);
        if (output_stream == nullptr) return fail("Unable to allocate audio output stream", AVERROR(ENOMEM));
        result = avcodec_parameters_from_context(output_stream->codecpar, this->encoder);
        if (result < 0) return fail("Could not configure audio output", result);
        output_stream->time_base = this->encoder->time_base;

        auto* output_buffer = static_cast<uint8_t*>(av_malloc(io_buffer_bytes));
        if (output_buffer == nullptr) return fail("Could not allocate audio output buffer", AVERROR(ENOMEM));
        this->output->pb = avio_alloc_context(output_buffer, io_buffer_bytes, 1, &this->output_sink, nullptr,
                                              write_stream_output, nullptr);
        if (this->output->pb == nullptr) {
            av_free(output_buffer);
            return fail("Could not create audio output context", AVERROR(ENOMEM));
        }
        this->output->flags |= AVFMT_FLAG_CUSTOM_IO;

        constexpr double maximum_duration_seconds = 1e9;
        const double clamped_seconds = std::isfinite(this->total_seconds) && this->total_seconds > 0
                                           ? std::min(this->total_seconds, maximum_duration_seconds)
                                           : 1.0;
        this->output->duration =
            std::max<int64_t>(1, static_cast<int64_t>(std::llround(clamped_seconds * AV_TIME_BASE)));

        AVDictionary* options = nullptr;
        av_dict_set(&options, "cluster_time_limit", "2000", 0);
        this->output_sink.emit = emit_header;
        result = avformat_write_header(this->output, &options);
        av_dict_free(&options);
        if (result < 0) {
            this->output_sink.emit = true;
            return fail("Could not write audio output header", result);
        }
        avio_flush(this->output->pb);
        this->output_sink.emit = true;
        this->last_written_dts = AV_NOPTS_VALUE;
        return this->output->pb->error < 0 ? fail("Could not deliver audio header", this->output->pb->error) : 0;
    }

    int allocate_buffers() {
        this->fifo = av_audio_fifo_alloc(this->encoder->sample_fmt, this->encoder->ch_layout.nb_channels,
                                         this->encoder->frame_size);
        this->decoded = av_frame_alloc();
        this->converted = av_frame_alloc();
        this->encoded = av_frame_alloc();
        this->packet = av_packet_alloc();
        this->encoded_packet = av_packet_alloc();
        if (this->fifo == nullptr || this->decoded == nullptr || this->converted == nullptr ||
            this->encoded == nullptr || this->packet == nullptr || this->encoded_packet == nullptr) {
            return fail("Unable to allocate audio frames", AVERROR(ENOMEM));
        }
        return 0;
    }

    int read_first_audio_packet() {
        const bool has_video = std::any_of(this->input->streams, this->input->streams + this->input->nb_streams,
                                           is_playback_video);
        if (!has_video && this->input->start_time != AV_NOPTS_VALUE) {
            this->origin =
                std::min<int64_t>(0, av_rescale_q(this->input->start_time, AV_TIME_BASE_Q, this->encoder->time_base));
            if (this->origin == AV_NOPTS_VALUE) return fail("Invalid audio timeline", AVERROR_INVALIDDATA);
        }
        int result;
        while ((result = av_read_frame(this->input, this->packet)) >= 0) {
            if (this->packet->stream_index == this->input_stream->index) {
                this->has_pending_packet = true;
                return 0;
            }
            av_packet_unref(this->packet);
        }
        return fail("Could not read the first audio packet", result);
    }

    void resolve_timeline() {
        if (this->input_stream->duration != AV_NOPTS_VALUE && this->input_stream->duration > 0) {
            this->total_seconds = this->input_stream->duration * av_q2d(this->input_stream->time_base);
            if (this->input_stream->start_time != AV_NOPTS_VALUE) {
                const double offset = this->input_stream->start_time * av_q2d(this->input_stream->time_base) -
                                      static_cast<double>(this->origin) / sample_rate;
                this->total_seconds += std::max(0.0, offset);
            }
        } else if (this->input->duration != AV_NOPTS_VALUE && this->input->duration > 0) {
            this->total_seconds = static_cast<double>(this->input->duration) / AV_TIME_BASE;
        }
    }

    int open(int64_t size, uint32_t track_index, uint32_t handle) {
        this->output_sink = StreamOutputSink{handle, true};
        if (open_input(size) < 0 || select_track(track_index) < 0 || open_decoder() < 0 || open_encoder() < 0) {
            return -1;
        }
        if (allocate_buffers() < 0 || read_first_audio_packet() < 0) return -1;
        resolve_timeline();
        return open_output(true);
    }

    int drain_encoder() {
        int result;
        while ((result = avcodec_receive_packet(this->encoder, this->encoded_packet)) >= 0) {
            const AVRational src_tb = this->encoder->time_base;
            const AVRational dst_tb = this->output->streams[0]->time_base;
            // Round down so libopus's -312 sample (-6.5ms) preroll maps to -7ms; matroskaenc adds its
            // +7ms CodecDelay offset so every 20ms Opus frame lands cleanly on 0, 20, 40... ms without overlap.
            if (this->encoded_packet->pts != AV_NOPTS_VALUE) {
                this->encoded_packet->pts = av_rescale_q_rnd(this->encoded_packet->pts, src_tb, dst_tb, AV_ROUND_DOWN);
            }
            if (this->encoded_packet->dts != AV_NOPTS_VALUE) {
                this->encoded_packet->dts = av_rescale_q_rnd(this->encoded_packet->dts, src_tb, dst_tb, AV_ROUND_DOWN);
            }
            if (this->encoded_packet->duration > 0) {
                this->encoded_packet->duration = av_rescale_q(this->encoded_packet->duration, src_tb, dst_tb);
            }
            this->encoded_packet->stream_index = 0;
            if (this->encoded_packet->dts != AV_NOPTS_VALUE && this->encoded_packet->pts != AV_NOPTS_VALUE &&
                this->encoded_packet->pts < this->encoded_packet->dts) {
                this->encoded_packet->dts = this->encoded_packet->pts;
            }
            if (this->last_written_dts != AV_NOPTS_VALUE && this->encoded_packet->dts != AV_NOPTS_VALUE &&
                this->encoded_packet->dts <= this->last_written_dts) {
                this->encoded_packet->dts = this->last_written_dts + 1;
                if (this->encoded_packet->pts != AV_NOPTS_VALUE &&
                    this->encoded_packet->pts < this->encoded_packet->dts) {
                    this->encoded_packet->pts = this->encoded_packet->dts;
                }
            }
            if (this->encoded_packet->dts != AV_NOPTS_VALUE) this->last_written_dts = this->encoded_packet->dts;

            const int64_t pkt_pts = this->encoded_packet->pts != AV_NOPTS_VALUE ? this->encoded_packet->pts
                                                                                : this->encoded_packet->dts;
            const int64_t pkt_dur = this->encoded_packet->duration > 0 ? this->encoded_packet->duration : 1;
            if (pkt_pts != AV_NOPTS_VALUE) {
                this->chunk_min_pts =
                    this->chunk_min_pts == AV_NOPTS_VALUE ? pkt_pts : std::min(this->chunk_min_pts, pkt_pts);
                this->chunk_max_end = this->chunk_max_end == AV_NOPTS_VALUE
                                          ? (pkt_pts + pkt_dur)
                                          : std::max(this->chunk_max_end, pkt_pts + pkt_dur);
            }

            result = av_write_frame(this->output, this->encoded_packet);
            av_packet_unref(this->encoded_packet);
            if (result < 0) return result;
        }
        return result == AVERROR(EAGAIN) || result == AVERROR_EOF ? 0 : result;
    }

    int encode_pending(bool final = false) {
        while (av_audio_fifo_size(this->fifo) >= this->encoder->frame_size ||
               (final && av_audio_fifo_size(this->fifo) > 0)) {
            const int samples = std::min(av_audio_fifo_size(this->fifo), this->encoder->frame_size);
            int result = prepare_frame(this->encoded, this->encoder, samples);
            if (result < 0) return result;
            if (av_audio_fifo_read(this->fifo, reinterpret_cast<void**>(this->encoded->extended_data), samples) !=
                samples) {
                return AVERROR(EIO);
            }
            this->encoded->pts = this->next_pts;
            this->next_pts += samples;
            result = avcodec_send_frame(this->encoder, this->encoded);
            if (result < 0) return result;
            result = drain_encoder();
            if (result < 0) return result;
        }
        return 0;
    }

    int append_samples(AVFrame* frame, int offset, int count) {
        if (this->written_samples >= this->max_written_samples) return 0;
        count = static_cast<int>(std::min<int64_t>(count, this->max_written_samples - this->written_samples));
        if (count <= 0) return 0;
        const int channels = this->encoder->ch_layout.nb_channels;
        const bool planar = av_sample_fmt_is_planar(this->encoder->sample_fmt);
        const int stride = av_get_bytes_per_sample(this->encoder->sample_fmt) * (planar ? 1 : channels);
        uint8_t* planes[AV_NUM_DATA_POINTERS] = {};
        for (int channel = 0; channel < (planar ? channels : 1); ++channel) {
            planes[channel] = frame->extended_data[channel] + offset * stride;
        }
        int result = av_audio_fifo_realloc(this->fifo, av_audio_fifo_size(this->fifo) + count);
        if (result < 0) return result;
        if (av_audio_fifo_write(this->fifo, reinterpret_cast<void**>(planes), count) != count) return AVERROR(EIO);
        this->written_samples += count;
        return encode_pending();
    }

    int append_silence(int64_t samples) {
        if (samples > maximum_silence_samples - this->silence_samples) return AVERROR_INVALIDDATA;
        while (samples > 0) {
            const int count = static_cast<int>(std::min<int64_t>(samples, this->encoder->frame_size));
            int result = prepare_frame(this->encoded, this->encoder, count);
            if (result < 0) return result;
            result = av_samples_set_silence(this->encoded->extended_data, 0, count,
                                            this->encoder->ch_layout.nb_channels, this->encoder->sample_fmt);
            if (result < 0) return result;
            const int64_t before = this->written_samples;
            result = append_samples(this->encoded, 0, count);
            this->silence_samples += this->written_samples - before;
            if (result < 0) return result;
            samples -= count;
        }
        return 0;
    }

    int append_converted(int samples, int64_t target) {
        const int64_t tolerance = std::max<int64_t>(
            sample_rate / 1000, av_rescale_q(1, this->input_stream->time_base, this->encoder->time_base));
        if (this->source_position_known) {
            int64_t delta;
            if (__builtin_sub_overflow(target, this->source_position, &delta)) return AVERROR_INVALIDDATA;
            if (delta >= -tolerance && delta <= tolerance) target = this->source_position;
        }
        int64_t difference;
        if (__builtin_add_overflow(target, static_cast<int64_t>(samples), &this->source_position) ||
            __builtin_sub_overflow(target, this->written_samples, &difference)) {
            return AVERROR_INVALIDDATA;
        }
        this->source_position_known = true;

        // Trim samples preceding trim_before (media origin or seek target during preroll).
        if (target < this->trim_before) {
            const int64_t before_target = this->trim_before - target;
            if (before_target >= samples) {
                this->trimmed_samples += samples;
                return 0;
            }
            const int skip = static_cast<int>(before_target);
            this->trimmed_samples += skip;
            return append_samples(this->converted, skip, samples - skip);
        }

        if (difference > tolerance) {
            const int result = append_silence(difference);
            if (result < 0) return result;
        }
        int skip = 0;
        if (difference < -tolerance) {
            skip = difference <= -static_cast<int64_t>(samples) ? samples : static_cast<int>(-difference);
        }
        this->trimmed_samples += skip;
        return append_samples(this->converted, skip, samples - skip);
    }

    int drain_resampler() {
        if (this->resampler == nullptr) return 0;
        while (true) {
            const int capacity = static_cast<int>(swr_get_delay(this->resampler, sample_rate));
            if (capacity <= 0) return 0;
            int result = prepare_frame(this->converted, this->encoder, capacity);
            if (result < 0) return result;
            const int samples = swr_convert(this->resampler, this->converted->extended_data, capacity, nullptr, 0);
            if (samples <= 0) return samples;
            result = append_converted(samples, this->source_position_known ? this->source_position : this->written_samples);
            if (result < 0) return result;
        }
    }

    int configure_resampler() {
        if (this->resampler != nullptr && this->resampler_sample_rate == this->decoded->sample_rate &&
            this->resampler_format == this->decoded->format &&
            av_channel_layout_compare(&this->resampler_layout, &this->decoded->ch_layout) == 0) {
            return 0;
        }
        int result = drain_resampler();
        if (result < 0) return result;
        swr_free(&this->resampler);
        av_channel_layout_uninit(&this->resampler_layout);
        result = av_channel_layout_copy(&this->resampler_layout, &this->decoded->ch_layout);
        if (result < 0) return result;
        this->resampler_format = static_cast<AVSampleFormat>(this->decoded->format);
        this->resampler_sample_rate = this->decoded->sample_rate;
        char layout_name[64] = {};
        av_channel_layout_describe(&this->resampler_layout, layout_name, sizeof(layout_name));
        char message[256] = {};
        std::snprintf(message, sizeof(message), "Decoded audio format: sample_rate=%d channels=%s format=%s",
                      this->resampler_sample_rate, layout_name, av_get_sample_fmt_name(this->resampler_format));
        runtime_diagnostic(DiagnosticLevel::trace, message);
        result = swr_alloc_set_opts2(&this->resampler, &this->encoder->ch_layout, this->encoder->sample_fmt,
                                     this->encoder->sample_rate, &this->resampler_layout, this->resampler_format,
                                     this->resampler_sample_rate, 0, nullptr);
        return result < 0 ? result : swr_init(this->resampler);
    }

    int convert_frame() {
        int result = configure_resampler();
        if (result < 0) return result;
        const int64_t delay = swr_get_delay(this->resampler, this->resampler_sample_rate);
        const int capacity = static_cast<int>(av_rescale_rnd(delay + this->decoded->nb_samples,
                                                             this->encoder->sample_rate, this->resampler_sample_rate,
                                                             AV_ROUND_UP));
        result = prepare_frame(this->converted, this->encoder, capacity);
        if (result < 0) return result;
        const int samples = swr_convert(this->resampler, this->converted->extended_data, capacity,
                                        const_cast<const uint8_t**>(this->decoded->extended_data),
                                        this->decoded->nb_samples);
        if (samples <= 0) return samples;

        int64_t target = this->source_position_known ? this->source_position : this->written_samples;
        if (this->decoded->best_effort_timestamp != AV_NOPTS_VALUE) {
            const int64_t timestamp =
                av_rescale_q(this->decoded->best_effort_timestamp, this->input_stream->time_base, this->encoder->time_base);
            const int64_t delay_samples =
                av_rescale_q(delay, AVRational{1, this->resampler_sample_rate}, this->encoder->time_base);
            if (timestamp == AV_NOPTS_VALUE || delay_samples == AV_NOPTS_VALUE ||
                __builtin_sub_overflow(timestamp, this->origin, &target) ||
                __builtin_sub_overflow(target, delay_samples, &target)) {
                return AVERROR_INVALIDDATA;
            }
        }
        return append_converted(samples, target);
    }

    int tolerate_decode_error(int result) {
        if (result == AVERROR(ENOMEM)) return result;
        ++this->decoder_errors;
        return 0;
    }

    int receive_frames() {
        while (true) {
            int result = avcodec_receive_frame(this->decoder, this->decoded);
            if (result == AVERROR(EAGAIN) || result == AVERROR_EOF) return 0;
            result = result < 0 ? tolerate_decode_error(result) : convert_frame();
            if (result < 0) return result;
        }
    }

    int flush_eof() {
        int result = avcodec_send_packet(this->decoder, nullptr);
        if (result < 0 && result != AVERROR_EOF) return result;
        result = receive_frames();
        if (result < 0) return result;
        result = drain_resampler();
        if (result < 0) return result;
        result = encode_pending(true);
        if (result < 0) return result;
        result = avcodec_send_frame(this->encoder, nullptr);
        if (result < 0 && result != AVERROR_EOF) return result;
        return drain_encoder();
    }

    int seek(double target_seconds) {
        if (!std::isfinite(target_seconds) || target_seconds < 0) {
            return fail("Invalid audio seek target", AVERROR(EINVAL));
        }
        const double clamped = this->total_seconds > 0 ? std::min(target_seconds, this->total_seconds) : target_seconds;
        const int64_t target_sample = static_cast<int64_t>(std::llround(clamped * sample_rate));
        const double preroll = std::max(0.0, clamped - seek_preroll_seconds);
        const int64_t preroll_samples = static_cast<int64_t>(std::llround(preroll * sample_rate)) + this->origin;
        const int64_t stream_ts = av_rescale_q(preroll_samples, AVRational{1, sample_rate}, this->input_stream->time_base);

        if (this->has_pending_packet) {
            av_packet_unref(this->packet);
            this->has_pending_packet = false;
        }
        int result = AVERROR(ENOSYS);
        const bool is_matroska = this->input->iformat != nullptr && this->input->iformat->name != nullptr &&
                                 std::strstr(this->input->iformat->name, "matroska") != nullptr;
        if (is_matroska) {
            // Matroska Cues typically only index the video track; seeking on that stream avoids scanning clusters linearly.
            for (unsigned index = 0; index < this->input->nb_streams; ++index) {
                AVStream* candidate = this->input->streams[index];
                if (!is_playback_video(candidate)) continue;
                const int64_t video_ts = av_rescale_q(preroll_samples, AVRational{1, sample_rate}, candidate->time_base);
                result = av_seek_frame(this->input, static_cast<int>(index), video_ts, AVSEEK_FLAG_BACKWARD);
                if (result >= 0) break;
            }
        }
        if (result < 0) {
            result = av_seek_frame(this->input, this->input_stream->index, stream_ts, AVSEEK_FLAG_BACKWARD);
        }
        if (result < 0) {
            const int64_t fallback_us = static_cast<int64_t>(std::llround(preroll * AV_TIME_BASE));
            result = av_seek_frame(this->input, -1, fallback_us, AVSEEK_FLAG_BACKWARD);
        }
        if (result < 0) {
            // Final fallback for unindexed streams: rewind to start and trim forward.
            result = av_seek_frame(this->input, -1, 0, AVSEEK_FLAG_BACKWARD);
            if (result < 0) return fail("Could not seek audio stream", result);
        }

        avcodec_flush_buffers(this->decoder);
        swr_free(&this->resampler);
        av_channel_layout_uninit(&this->resampler_layout);
        this->resampler_format = AV_SAMPLE_FMT_NONE;
        this->resampler_sample_rate = 0;
        av_audio_fifo_reset(this->fifo);

        result = open_encoder();
        if (result < 0) return result;
        // Recreate output muxer suppressing the duplicate init header so mux.c accepts non-monotonic seeks.
        result = open_output(false);
        if (result < 0) return result;

        this->written_samples = target_sample;
        this->next_pts = target_sample;
        this->trim_before = target_sample;
        this->source_position = target_sample;
        this->source_position_known = false;
        this->eof = false;
        return 0;
    }

    int read_chunk(double& out_start, double& out_end, bool& out_eof) {
        const int64_t chunk_start = this->next_pts;
        out_start = static_cast<double>(chunk_start) / sample_rate;
        this->chunk_min_pts = AV_NOPTS_VALUE;
        this->chunk_max_end = AV_NOPTS_VALUE;
        if (this->eof) {
            out_end = out_start;
            out_eof = true;
            return 0;
        }

        while (this->next_pts - chunk_start < chunk_target_samples) {
            int read_result = 0;
            if (this->has_pending_packet) {
                this->has_pending_packet = false;
            } else {
                read_result = av_read_frame(this->input, this->packet);
            }
            if (read_result == AVERROR_EOF) {
                const int fin = flush_eof();
                if (fin < 0) return fail("Could not finish audio stream", fin);
                this->eof = true;
                break;
            }
            if (read_result < 0) return fail("Could not read audio packets", read_result);

            int result = 0;
            if (this->packet->stream_index == this->input_stream->index) {
                result = avcodec_send_packet(this->decoder, this->packet);
                if (result < 0) result = tolerate_decode_error(result);
                if (result >= 0) result = receive_frames();
            }
            av_packet_unref(this->packet);
            if (result < 0) return fail("Could not transcode audio chunk", result);
        }

        if (this->chunk_min_pts != AV_NOPTS_VALUE || this->eof) {
            const int flush_result =
                this->eof ? av_write_trailer(this->output) : av_write_frame(this->output, nullptr);
            if (flush_result < 0) return fail("Could not flush audio fragment", flush_result);
            avio_flush(this->output->pb);
            if (this->output->pb->error < 0) return fail("Could not deliver audio fragment", this->output->pb->error);
            if (this->chunk_min_pts != AV_NOPTS_VALUE) {
                const double tb = av_q2d(this->output->streams[0]->time_base);
                out_start = std::max(0.0, this->chunk_min_pts * tb);
                out_end = this->eof ? static_cast<double>(this->written_samples) / sample_rate
                                    : std::max(out_start, this->chunk_max_end * tb);
            } else {
                out_end = this->eof ? static_cast<double>(this->written_samples) / sample_rate : out_start;
            }
        } else {
            out_end = out_start;
        }

        out_eof = this->eof;
        return 0;
    }
};

inline std::map<uint32_t, std::unique_ptr<AudioStreamSession>>& audio_stream_sessions() {
    static std::map<uint32_t, std::unique_ptr<AudioStreamSession>> sessions;
    return sessions;
}

inline uint32_t next_audio_stream_handle() {
    static uint32_t counter = 0;
    return ++counter;
}

inline std::string& audio_stream_result_json() {
    static std::string result;
    return result;
}

inline const char* audio_stream_open(double input_size, uint32_t track_index) noexcept {
    if (!std::isfinite(input_size) || input_size <= 0 || input_size > javascript_max_safe_integer ||
        std::floor(input_size) != input_size) {
        fail("Invalid audio stream arguments", AVERROR(EINVAL));
        return nullptr;
    }
    last_error.clear();
    const uint32_t handle = next_audio_stream_handle();
    auto session = std::make_unique<AudioStreamSession>();
    if (session->open(static_cast<int64_t>(input_size), track_index, handle) < 0) return nullptr;
    const double duration = session->total_seconds;
    const char* mime = AudioStreamSession::mime_type();
    audio_stream_sessions()[handle] = std::move(session);

    auto& json = audio_stream_result_json();
    char number[64] = {};
    std::snprintf(number, sizeof(number), "%.6f", std::isfinite(duration) && duration > 0 ? duration : 0.0);
    json = "{\"handle\":" + std::to_string(handle) + ",\"duration\":" + number + ",\"mimeType\":";
    asb::append_json_string(json, mime);
    json += "}";
    return json.c_str();
}

inline const char* audio_stream_read(uint32_t handle) noexcept {
    last_error.clear();
    auto& sessions = audio_stream_sessions();
    const auto it = sessions.find(handle);
    if (it == sessions.end()) {
        fail("Unknown audio stream handle", AVERROR(EINVAL));
        return nullptr;
    }
    double start = 0, end = 0;
    bool eof = false;
    if (it->second->read_chunk(start, end, eof) < 0) return nullptr;

    auto& json = audio_stream_result_json();
    char buffer[128] = {};
    std::snprintf(buffer, sizeof(buffer), "{\"start\":%.6f,\"end\":%.6f,\"eof\":%s}", start, end,
                  eof ? "true" : "false");
    json = buffer;
    return json.c_str();
}

inline int audio_stream_seek(uint32_t handle, double target_seconds) noexcept {
    last_error.clear();
    auto& sessions = audio_stream_sessions();
    const auto it = sessions.find(handle);
    if (it == sessions.end()) return fail("Unknown audio stream handle", AVERROR(EINVAL));
    return it->second->seek(target_seconds);
}

inline void audio_stream_close(uint32_t handle) noexcept { audio_stream_sessions().erase(handle); }

/**
 * Extracts and encodes a single [start_seconds, end_seconds] WebM/Opus clip starting at 0s.
 * Shares the same timeline origin and preroll trimming as AudioStreamSession.
 */
inline double clip_audio(double input_size, uint32_t track_index, double start_seconds, double end_seconds) noexcept {
    if (!std::isfinite(input_size) || input_size <= 0 || input_size > javascript_max_safe_integer ||
        std::floor(input_size) != input_size || !std::isfinite(start_seconds) || !std::isfinite(end_seconds) ||
        start_seconds < 0 || end_seconds <= start_seconds) {
        return fail("Invalid audio clip arguments", AVERROR(EINVAL));
    }
    last_error.clear();

    // Reuse AudioStreamSession setup, encoding [start_seconds, end_seconds] into a standalone 0-based WebM/Opus clip.
    AudioStreamSession session;
    session.output_sink = StreamOutputSink{0, true};
    if (session.open_input(static_cast<int64_t>(input_size)) < 0 || session.select_track(track_index) < 0 ||
        session.open_decoder() < 0 || session.open_encoder() < 0 || session.allocate_buffers() < 0 ||
        session.read_first_audio_packet() < 0) {
        return -1;
    }
    session.resolve_timeline();

    const int64_t start_sample = static_cast<int64_t>(std::llround(start_seconds * AudioStreamSession::sample_rate));
    const int64_t end_sample = static_cast<int64_t>(std::llround(end_seconds * AudioStreamSession::sample_rate));
    const int64_t clip_samples = end_sample - start_sample;
    if (clip_samples <= 0) return fail("Invalid audio clip duration", AVERROR(EINVAL));

    session.total_seconds = end_seconds - start_seconds;
    if (session.open_output(true) < 0) return -1;

    // Seek to preroll before start_seconds if not near the start of the file.
    if (start_seconds > AudioStreamSession::seek_preroll_seconds) {
        const double preroll = std::max(0.0, start_seconds - AudioStreamSession::seek_preroll_seconds);
        const int64_t preroll_samples =
            static_cast<int64_t>(std::llround(preroll * AudioStreamSession::sample_rate)) + session.origin;
        const int64_t stream_ts =
            av_rescale_q(preroll_samples, AVRational{1, AudioStreamSession::sample_rate}, session.input_stream->time_base);
        if (session.has_pending_packet) {
            av_packet_unref(session.packet);
            session.has_pending_packet = false;
        }
        int seek_res = av_seek_frame(session.input, session.input_stream->index, stream_ts, AVSEEK_FLAG_BACKWARD);
        if (seek_res < 0) {
            seek_res = av_seek_frame(session.input, -1, static_cast<int64_t>(std::llround(preroll * AV_TIME_BASE)),
                                     AVSEEK_FLAG_BACKWARD);
        }
        if (seek_res < 0) {
            seek_res = av_seek_frame(session.input, -1, 0, AVSEEK_FLAG_BACKWARD);
            if (seek_res < 0) return fail("Could not seek audio for clipping", seek_res);
        }
        avcodec_flush_buffers(session.decoder);
    }

    // Shift origin by start_sample so decoded frames at start_seconds map to output sample 0.
    if (__builtin_add_overflow(session.origin, start_sample, &session.origin)) {
        return fail("Invalid audio clip timeline", AVERROR_INVALIDDATA);
    }
    session.written_samples = 0;
    session.max_written_samples = clip_samples;
    session.next_pts = 0;
    session.trim_before = 0;
    session.source_position = 0;
    session.source_position_known = false;

    while (session.written_samples < clip_samples) {
        int read_result = 0;
        if (session.has_pending_packet) {
            session.has_pending_packet = false;
        } else {
            read_result = av_read_frame(session.input, session.packet);
        }
        if (read_result == AVERROR_EOF) break;
        if (read_result < 0) return fail("Could not read audio packets", read_result);

        int result = 0;
        if (session.packet->stream_index == session.input_stream->index) {
            result = avcodec_send_packet(session.decoder, session.packet);
            if (result < 0) result = session.tolerate_decode_error(result);
            if (result >= 0) result = session.receive_frames();
        }
        av_packet_unref(session.packet);
        if (result < 0) return fail("Could not clip audio", result);
    }

    if (session.written_samples < clip_samples) {
        const int fin = session.flush_eof();
        if (fin < 0) return fail("Could not finish audio clip", fin);
    } else {
        int result = session.encode_pending(true);
        if (result < 0) return fail("Could not encode audio clip tail", result);
        result = avcodec_send_frame(session.encoder, nullptr);
        if (result < 0 && result != AVERROR_EOF) return fail("Could not flush audio clip encoder", result);
        result = session.drain_encoder();
        if (result < 0) return fail("Could not drain audio clip encoder", result);
    }

    const int trailer = av_write_trailer(session.output);
    if (trailer < 0) return fail("Could not finalize audio clip", trailer);
    avio_flush(session.output->pb);
    if (session.output->pb->error < 0) return fail("Could not deliver audio clip", session.output->pb->error);
    if (session.next_pts == 0) return fail("The audio clip contains no decodable audio", AVERROR_INVALIDDATA);
    return static_cast<double>(session.next_pts) / AudioStreamSession::sample_rate;
}

} // namespace asb::detail

#endif
