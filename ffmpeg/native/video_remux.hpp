#ifndef ASB_VIDEO_REMUX_HPP
#define ASB_VIDEO_REMUX_HPP

#include "audio_stream.hpp"
#include "diagnostics.hpp"
#include "error.hpp"
#include "host_io.hpp"
#include "json.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <map>
#include <memory>
#include <string>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/opt.h>
}

namespace asb::detail {

/**
 * Stateful, seekable, copy-only video remuxer (MKV -> video-only fMP4).
 * Emits one GOP per read_gop() call as a moof+mdat fragment with real timeline tfdt,
 * keeping video remuxing decoupled from audio transcoding.
 */
struct VideoRemuxSession {
    InputBuffer input_buffer{0};
    StreamOutputSink output_sink{};

    AVFormatContext* input = nullptr;
    AVIOContext* input_io = nullptr;
    AVStream* input_stream = nullptr;
    int video_stream_index = -1;

    AVFormatContext* output = nullptr;
    AVStream* output_stream = nullptr;
    AVPacket* packet = nullptr;
    AVPacket* pending_packet = nullptr;
    bool has_pending_packet = false;

    int64_t origin = 0;
    double total_seconds = 0;
    int64_t last_written_dts = AV_NOPTS_VALUE;
    int64_t default_frame_duration_out = 0;
    bool awaiting_keyframe = true;
    bool eof = false;

    ~VideoRemuxSession() {
        close_output();
        av_packet_free(&this->pending_packet);
        av_packet_free(&this->packet);
        if (this->input != nullptr) {
            this->input->pb = nullptr;
            avformat_close_input(&this->input);
        }
        if (this->input_io != nullptr) {
            av_freep(&this->input_io->buffer);
            avio_context_free(&this->input_io);
        }
    }

    void close_output() {
        if (this->output != nullptr) {
            if (this->output->pb != nullptr) {
                av_freep(&this->output->pb->buffer);
                avio_context_free(&this->output->pb);
            }
            avformat_free_context(this->output);
            this->output = nullptr;
            this->output_stream = nullptr;
        }
    }

    int open_input(int64_t size, uint32_t track_index) {
        this->input_buffer = InputBuffer{size, 0};
        auto* io_buffer = static_cast<uint8_t*>(av_malloc(io_buffer_bytes));
        if (io_buffer == nullptr) return fail("Unable to allocate FFmpeg input buffer", AVERROR(ENOMEM));
        this->input_io =
            avio_alloc_context(io_buffer, io_buffer_bytes, 0, &this->input_buffer, read_input, nullptr, seek_input);
        if (this->input_io == nullptr) {
            av_free(io_buffer);
            return fail("Unable to initialize FFmpeg input I/O", AVERROR(ENOMEM));
        }

        this->input = avformat_alloc_context();
        if (this->input == nullptr) return fail("Unable to allocate FFmpeg input context", AVERROR(ENOMEM));
        this->input->pb = this->input_io;
        this->input->flags |= AVFMT_FLAG_CUSTOM_IO;

        if (const int status = avformat_open_input(&this->input, nullptr, nullptr, nullptr); status < 0) {
            return fail("Unable to open video container", status);
        }
        if (const int status = avformat_find_stream_info(this->input, nullptr); status < 0) {
            return fail("Unable to inspect video streams", status);
        }

        uint32_t seen_video = 0;
        for (unsigned index = 0; index < this->input->nb_streams; ++index) {
            AVStream* stream = this->input->streams[index];
            if (stream->codecpar->codec_type != AVMEDIA_TYPE_VIDEO) continue;
            if ((stream->disposition & AV_DISPOSITION_ATTACHED_PIC) != 0) continue;
            if (seen_video == track_index) {
                this->input_stream = stream;
                this->video_stream_index = static_cast<int>(index);
                break;
            }
            ++seen_video;
        }
        if (this->input_stream == nullptr) return fail("Selected video track does not exist", AVERROR_STREAM_NOT_FOUND);

        for (unsigned index = 0; index < this->input->nb_streams; ++index) {
            if (static_cast<int>(index) != this->video_stream_index) {
                this->input->streams[index]->discard = AVDISCARD_ALL;
            }
        }

        if (this->input_stream->start_time != AV_NOPTS_VALUE && this->input_stream->start_time > 0) {
            this->origin = this->input_stream->start_time;
        }
        if (this->input_stream->duration != AV_NOPTS_VALUE && this->input_stream->duration > 0) {
            this->total_seconds = this->input_stream->duration * av_q2d(this->input_stream->time_base);
        } else if (this->input->duration != AV_NOPTS_VALUE && this->input->duration > 0) {
            this->total_seconds = static_cast<double>(this->input->duration) / AV_TIME_BASE;
        }

        this->packet = av_packet_alloc();
        this->pending_packet = av_packet_alloc();
        if (this->packet == nullptr || this->pending_packet == nullptr) {
            return fail("Unable to allocate FFmpeg video packet", AVERROR(ENOMEM));
        }
        return 0;
    }

    int open_output(bool emit_header, bool discont) {
        close_output();
        if (const int status = avformat_alloc_output_context2(&this->output, nullptr, "mp4", nullptr); status < 0) {
            return fail("Unable to allocate fMP4 video muxer", status);
        }
        auto* io_buffer = static_cast<uint8_t*>(av_malloc(io_buffer_bytes));
        if (io_buffer == nullptr) return fail("Unable to allocate FFmpeg output buffer", AVERROR(ENOMEM));
        this->output->pb = avio_alloc_context(io_buffer, io_buffer_bytes, 1, &this->output_sink, nullptr,
                                              write_stream_output, nullptr);
        if (this->output->pb == nullptr) {
            av_free(io_buffer);
            return fail("Unable to initialize FFmpeg output I/O", AVERROR(ENOMEM));
        }

        AVStream* out_stream = avformat_new_stream(this->output, nullptr);
        if (out_stream == nullptr) return fail("Unable to create fMP4 video stream", AVERROR(ENOMEM));
        if (const int status = avcodec_parameters_copy(out_stream->codecpar, this->input_stream->codecpar);
            status < 0) {
            return fail("Unable to copy video codec parameters", status);
        }

        // Safari / ManagedMediaSource requires hvc1 (in-band parameter sets in moov) rather than hev1.
        if (out_stream->codecpar->codec_id == AV_CODEC_ID_HEVC) {
            out_stream->codecpar->codec_tag = MKTAG('h', 'v', 'c', '1');
        } else {
            out_stream->codecpar->codec_tag = 0;
        }
        out_stream->sample_aspect_ratio = this->input_stream->sample_aspect_ratio;
        out_stream->avg_frame_rate = this->input_stream->avg_frame_rate;
        out_stream->time_base =
            this->input_stream->time_base.num > 0 ? this->input_stream->time_base : AVRational{1, 1000};
        this->output_stream = out_stream;

        AVDictionary* options = nullptr;
        av_dict_set(&options, "movflags",
                    discont ? "empty_moov+default_base_moof+frag_custom+frag_discont"
                            : "empty_moov+default_base_moof+frag_custom",
                    0);
        av_dict_set(&options, "use_editlist", "0", 0);
        this->output->avoid_negative_ts = AVFMT_AVOID_NEG_TS_DISABLED;

        this->output_sink.emit = emit_header;
        const int header_status = avformat_write_header(this->output, &options);
        av_dict_free(&options);
        if (header_status < 0) return fail("Unable to write fMP4 video header", header_status);
        avio_flush(this->output->pb);
        this->output_sink.emit = true;
        this->last_written_dts = AV_NOPTS_VALUE;

        AVRational fps = this->input_stream->avg_frame_rate;
        if (fps.num <= 0 || fps.den <= 0) fps = this->input_stream->r_frame_rate;
        if (fps.num > 0 && fps.den > 0) {
            this->default_frame_duration_out =
                std::max<int64_t>(1, av_rescale_q(1, av_inv_q(fps), this->output_stream->time_base));
        } else {
            this->default_frame_duration_out =
                std::max<int64_t>(1, av_rescale_q(1, AVRational{1, 30}, this->output_stream->time_base));
        }
        return 0;
    }

    int open(uint32_t handle, double input_size, uint32_t track_index) {
        this->output_sink.handle = handle;
        if (!std::isfinite(input_size) || input_size <= 0 || input_size > javascript_max_safe_integer ||
            std::floor(input_size) != input_size) {
            return fail("Invalid FFmpeg input size", AVERROR(EINVAL));
        }
        if (const int status = open_input(static_cast<int64_t>(input_size), track_index); status < 0) return status;
        return open_output(/*emit_header=*/true, /*discont=*/true);
    }

    int next_video_packet(AVPacket* out) {
        if (this->has_pending_packet) {
            av_packet_move_ref(out, this->pending_packet);
            this->has_pending_packet = false;
            return 0;
        }
        while (true) {
            const int status = av_read_frame(this->input, out);
            if (status < 0) return status;
            if (out->stream_index == this->video_stream_index) return 0;
            av_packet_unref(out);
        }
    }

    int write_remuxed_packet(AVPacket* pkt, int64_t pts_shift_in_tb, double& min_pts_sec, double& max_end_sec,
                             bool& has_bounds, int64_t next_dts_in_tb = AV_NOPTS_VALUE) {
        int64_t pts = pkt->pts;
        int64_t dts = pkt->dts;
        if (pts == AV_NOPTS_VALUE && dts != AV_NOPTS_VALUE) pts = dts;
        if (dts == AV_NOPTS_VALUE && pts != AV_NOPTS_VALUE) dts = pts;
        if (pts == AV_NOPTS_VALUE) {
            pts = this->last_written_dts == AV_NOPTS_VALUE ? 0 : this->last_written_dts;
            dts = pts;
        } else {
            pts -= pts_shift_in_tb;
            dts -= pts_shift_in_tb;
        }

        const AVRational in_tb = this->input_stream->time_base;
        const AVRational out_tb = this->output_stream->time_base;
        int64_t out_pts = av_rescale_q(pts, in_tb, out_tb);
        int64_t out_dts = av_rescale_q(dts, in_tb, out_tb);
        int64_t out_dur =
            pkt->duration > 0 ? av_rescale_q(pkt->duration, in_tb, out_tb) : this->default_frame_duration_out;

        if (this->last_written_dts != AV_NOPTS_VALUE && out_dts <= this->last_written_dts) {
            const int64_t delta = (this->last_written_dts + 1) - out_dts;
            out_dts += delta;
            if (out_pts < out_dts) out_pts = out_dts;
        }
        if (next_dts_in_tb != AV_NOPTS_VALUE) {
            // Cap the GOP's trailing sample duration so 1ms MKV timestamp rounding never overlaps the next GOP's DTS.
            const int64_t next_out_dts = av_rescale_q(next_dts_in_tb - pts_shift_in_tb, in_tb, out_tb);
            if (next_out_dts > out_dts) out_dur = std::min(out_dur, next_out_dts - out_dts);
        }
        this->last_written_dts = out_dts;

        const double pts_sec = out_pts * av_q2d(out_tb);
        const double end_sec = (out_pts + std::max<int64_t>(1, out_dur)) * av_q2d(out_tb);
        if (!has_bounds) {
            min_pts_sec = pts_sec;
            max_end_sec = end_sec;
            has_bounds = true;
        } else {
            min_pts_sec = std::min(min_pts_sec, pts_sec);
            max_end_sec = std::max(max_end_sec, end_sec);
        }

        pkt->pts = out_pts;
        pkt->dts = out_dts;
        pkt->duration = out_dur;
        pkt->stream_index = 0;
        pkt->pos = -1;

        const int status = av_write_frame(this->output, pkt);
        if (status < 0) return fail("Unable to mux fMP4 video packet", status);
        return 0;
    }

    int read_gop(double& start_out, double& end_out) {
        start_out = 0;
        end_out = 0;
        if (this->eof) return 0;

        int packets_written = 0;
        double min_pts_sec = 0;
        double max_end_sec = 0;
        bool has_bounds = false;
        AVPacket* queued = av_packet_alloc();
        if (queued == nullptr) return fail("Unable to allocate video lookahead packet", AVERROR(ENOMEM));
        bool has_queued = false;

        int loop_status = 0;
        while (true) {
            const int status = next_video_packet(this->packet);
            if (status == AVERROR_EOF) {
                this->eof = true;
                if (has_queued) {
                    loop_status = write_remuxed_packet(queued, this->origin, min_pts_sec, max_end_sec, has_bounds);
                    av_packet_unref(queued);
                    has_queued = false;
                    if (loop_status >= 0) ++packets_written;
                }
                break;
            }
            if (status < 0) {
                loop_status = fail("Unable to read video packet", status);
                break;
            }

            const bool is_key = (this->packet->flags & AV_PKT_FLAG_KEY) != 0;
            if (this->awaiting_keyframe) {
                if (!is_key) {
                    av_packet_unref(this->packet);
                    continue;
                }
                this->awaiting_keyframe = false;
            } else if (has_queued && is_key) {
                const int64_t next_dts = this->packet->dts != AV_NOPTS_VALUE ? this->packet->dts : this->packet->pts;
                av_packet_move_ref(this->pending_packet, this->packet);
                this->has_pending_packet = true;
                loop_status =
                    write_remuxed_packet(queued, this->origin, min_pts_sec, max_end_sec, has_bounds, next_dts);
                av_packet_unref(queued);
                has_queued = false;
                if (loop_status >= 0) ++packets_written;
                break;
            }

            if (has_queued) {
                loop_status = write_remuxed_packet(queued, this->origin, min_pts_sec, max_end_sec, has_bounds);
                av_packet_unref(queued);
                has_queued = false;
                if (loop_status < 0) {
                    av_packet_unref(this->packet);
                    break;
                }
                ++packets_written;
            }
            av_packet_move_ref(queued, this->packet);
            has_queued = true;
        }
        av_packet_free(&queued);
        if (loop_status < 0) return loop_status;

        if (packets_written > 0) {
            const int flush_status = av_write_frame(this->output, nullptr);
            if (flush_status < 0) return fail("Unable to flush fMP4 video fragment", flush_status);
            avio_flush(this->output->pb);
            start_out = std::max(0.0, min_pts_sec);
            end_out = std::max(start_out, max_end_sec);
        }
        return 0;
    }

    int seek_input_to(double target_seconds) {
        const double clamped = std::max(0.0, target_seconds);
        const int64_t target_us = static_cast<int64_t>(std::llround(clamped * 1000000.0));
        const int64_t target_ts =
            this->origin + av_rescale_q(target_us, AVRational{1, 1000000}, this->input_stream->time_base);
        if (const int status = av_seek_frame(this->input, this->video_stream_index, target_ts, AVSEEK_FLAG_BACKWARD);
            status < 0) {
            if (clamped <= 0.001) {
                if (const int fallback = av_seek_frame(this->input, this->video_stream_index, 0, AVSEEK_FLAG_BYTE);
                    fallback < 0) {
                    return fail("Unable to seek video stream", status);
                }
            } else {
                return fail("Unable to seek video stream", status);
            }
        }
        av_packet_unref(this->pending_packet);
        this->has_pending_packet = false;
        this->eof = false;
        this->awaiting_keyframe = true;
        return 0;
    }

    int seek(double target_seconds) {
        if (const int status = seek_input_to(target_seconds); status < 0) return status;
        return open_output(/*emit_header=*/false, /*discont=*/true);
    }
};

inline std::map<uint32_t, std::unique_ptr<VideoRemuxSession>>& video_remux_sessions() {
    static std::map<uint32_t, std::unique_ptr<VideoRemuxSession>> sessions;
    return sessions;
}

inline uint32_t& next_video_remux_handle() {
    static uint32_t handle = 1;
    return handle;
}

inline std::string& video_remux_response() {
    static std::string response;
    return response;
}

inline const char* video_remux_open(double input_size, uint32_t track_index) noexcept {
    last_error.clear();
    auto session = std::make_unique<VideoRemuxSession>();
    const uint32_t handle = next_video_remux_handle()++;
    if (session->open(handle, input_size, track_index) < 0) return nullptr;

    char buffer[128] = {};
    std::snprintf(buffer, sizeof(buffer), "{\"handle\":%u,\"duration\":%.6f}", handle, session->total_seconds);
    video_remux_sessions().emplace(handle, std::move(session));
    video_remux_response() = buffer;
    return video_remux_response().c_str();
}

inline const char* video_remux_read(uint32_t handle) noexcept {
    last_error.clear();
    auto it = video_remux_sessions().find(handle);
    if (it == video_remux_sessions().end()) {
        fail("Unknown video remux handle", AVERROR(EINVAL));
        return nullptr;
    }
    double start = 0;
    double end = 0;
    if (it->second->read_gop(start, end) < 0) return nullptr;

    char buffer[128] = {};
    std::snprintf(buffer, sizeof(buffer), "{\"start\":%.6f,\"end\":%.6f,\"eof\":%s}", start, end,
                  it->second->eof ? "true" : "false");
    video_remux_response() = buffer;
    return video_remux_response().c_str();
}

inline int video_remux_seek(uint32_t handle, double target_seconds) noexcept {
    last_error.clear();
    auto it = video_remux_sessions().find(handle);
    if (it == video_remux_sessions().end()) return fail("Unknown video remux handle", AVERROR(EINVAL));
    if (!std::isfinite(target_seconds) || target_seconds < 0) {
        return fail("Invalid video seek timestamp", AVERROR(EINVAL));
    }
    return it->second->seek(target_seconds);
}

inline void video_remux_close(uint32_t handle) noexcept { video_remux_sessions().erase(handle); }

/**
 * Extract a standalone zero-based 1-GOP MP4 covering target_seconds for single-frame screenshot decoding.
 * Returns JSON `{"start": <gopStartSec>, "end": <gopEndSec>}` in source timeline seconds.
 */
inline const char* video_remux_gop(double input_size, uint32_t track_index, double target_seconds) noexcept {
    last_error.clear();
    if (!std::isfinite(target_seconds) || target_seconds < 0) {
        fail("Invalid video screenshot timestamp", AVERROR(EINVAL));
        return nullptr;
    }
    if (!std::isfinite(input_size) || input_size <= 0 || input_size > javascript_max_safe_integer ||
        std::floor(input_size) != input_size) {
        fail("Invalid FFmpeg input size", AVERROR(EINVAL));
        return nullptr;
    }

    VideoRemuxSession session;
    session.output_sink.handle = 0;
    if (session.open_input(static_cast<int64_t>(input_size), track_index) < 0) return nullptr;
    if (session.seek_input_to(target_seconds) < 0) return nullptr;

    const AVRational in_tb = session.input_stream->time_base;
    auto free_packets = [](std::vector<AVPacket*>& packets) {
        for (AVPacket* pkt : packets) av_packet_free(&pkt);
        packets.clear();
    };

    std::vector<AVPacket*> selected_gop;
    double selected_start_sec = 0;
    double selected_end_sec = 0;
    int64_t selected_base_ts = 0;

    // Advance GOP-by-GOP until we reach the GOP covering target_seconds (or EOF).
    while (!session.eof) {
        std::vector<AVPacket*> current_gop;
        int64_t min_dts = INT64_MAX;
        int64_t max_end_pts = INT64_MIN;

        while (true) {
            const int status = session.next_video_packet(session.packet);
            if (status == AVERROR_EOF) {
                session.eof = true;
                break;
            }
            if (status < 0) {
                free_packets(current_gop);
                free_packets(selected_gop);
                fail("Unable to read video packet for screenshot", status);
                return nullptr;
            }

            const bool is_key = (session.packet->flags & AV_PKT_FLAG_KEY) != 0;
            if (session.awaiting_keyframe) {
                if (!is_key) {
                    av_packet_unref(session.packet);
                    continue;
                }
                session.awaiting_keyframe = false;
            } else if (!current_gop.empty() && is_key) {
                av_packet_move_ref(session.pending_packet, session.packet);
                session.has_pending_packet = true;
                break;
            }

            AVPacket* clone = av_packet_alloc();
            if (clone == nullptr) {
                av_packet_unref(session.packet);
                free_packets(current_gop);
                free_packets(selected_gop);
                fail("Unable to allocate packet buffer for screenshot", AVERROR(ENOMEM));
                return nullptr;
            }
            av_packet_move_ref(clone, session.packet);

            int64_t pts = clone->pts != AV_NOPTS_VALUE ? clone->pts : clone->dts;
            int64_t dts = clone->dts != AV_NOPTS_VALUE ? clone->dts : pts;
            if (pts != AV_NOPTS_VALUE) {
                min_dts = std::min(min_dts, dts);
                const int64_t dur = clone->duration > 0 ? clone->duration : 1;
                max_end_pts = std::max(max_end_pts, pts + dur);
            }
            current_gop.push_back(clone);
        }

        if (current_gop.empty()) break;

        free_packets(selected_gop);
        selected_gop = std::move(current_gop);
        selected_base_ts = min_dts != INT64_MAX ? min_dts : session.origin;
        selected_start_sec = std::max(0.0, (selected_base_ts - session.origin) * av_q2d(in_tb));
        selected_end_sec =
            max_end_pts != INT64_MIN ? std::max(selected_start_sec, (max_end_pts - session.origin) * av_q2d(in_tb))
                                     : selected_start_sec;

        if (selected_end_sec >= target_seconds) break;
    }

    if (selected_gop.empty()) {
        fail("No video frames found near requested screenshot timestamp", AVERROR_EOF);
        return nullptr;
    }

    if (session.open_output(/*emit_header=*/true, /*discont=*/false) < 0) {
        free_packets(selected_gop);
        return nullptr;
    }

    double dummy_min = 0;
    double dummy_max = 0;
    bool has_bounds = false;
    for (AVPacket* pkt : selected_gop) {
        if (session.write_remuxed_packet(pkt, selected_base_ts, dummy_min, dummy_max, has_bounds) < 0) {
            free_packets(selected_gop);
            return nullptr;
        }
    }
    free_packets(selected_gop);

    if (const int status = av_write_frame(session.output, nullptr); status < 0) {
        fail("Unable to flush screenshot MP4 fragment", status);
        return nullptr;
    }
    if (const int status = av_write_trailer(session.output); status < 0) {
        fail("Unable to finalize screenshot MP4", status);
        return nullptr;
    }
    avio_flush(session.output->pb);

    char buffer[128] = {};
    std::snprintf(buffer, sizeof(buffer), "{\"start\":%.6f,\"end\":%.6f}", selected_start_sec, selected_end_sec);
    video_remux_response() = buffer;
    return video_remux_response().c_str();
}

} // namespace asb::detail

#endif
