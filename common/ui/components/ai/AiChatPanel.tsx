import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { AiClient, AiContextUsage } from '@project/common/ai';
import { AiContextFullError } from '@project/common/ai';
import type { ChatHistory, ChatMessage, CompactedChat } from '@project/common/ai/features/chat';
import {
    chatRequest,
    compactChat,
    compactionPoint,
    emptyChatHistory,
    fullChatUsage,
} from '@project/common/ai/features/chat';
import type { ExplainTarget } from '@project/common/ai/features/explain';
import AiMarkdown from '@project/common/ui/components/ai/AiMarkdown';
import { aiErrorMessage } from '@project/common/ui/components/ai/ai-messages';
import type { AiModels } from '@project/common/ui/hooks/use-ai-models';
import { useAiTextStream } from '@project/common/ui/hooks/use-ai-text-stream';
import type { AiTextStreamResult } from '@project/common/ui/hooks/use-ai-text-stream';
import { asbError } from '@project/common/util/log';

/** A chat message and, for requests the learner did not type, what the conversation shows instead. */
interface ChatEntry extends ChatMessage {
    readonly label?: string;
}

type Conversation = ChatHistory<ChatEntry>;

/** Why the last request was not answered: it did not fit, or it failed. */
type ChatProblem = { readonly kind: 'full' } | { readonly kind: 'failed'; readonly error: unknown };

/** Why a request that was not stopped got no answer the chat can show, including an empty one. */
const unansweredProblem = (result: NonNullable<AiTextStreamResult>): ChatProblem => {
    if (!('error' in result)) return { kind: 'failed', error: new Error('The model gave no answer') };
    return result.error instanceof AiContextFullError ? { kind: 'full' } : { kind: 'failed', error: result.error };
};

/** From this share of the context used, the panel offers to compact the conversation. */
const compactOfferUsage = 0.85;

interface Compaction {
    readonly controller: AbortController;
    readonly done: Promise<unknown>;
}

interface Props {
    ai: AiClient;
    models: AiModels;
    /** asbplayer's UI language, which messages from the panel itself are written in. */
    uiLanguage: string;
    title: string | undefined;
    explainTarget: ExplainTarget | undefined;
}

function Message({ role, content, label }: ChatEntry) {
    return (
        <Box
            sx={{
                alignSelf: role === 'user' ? 'flex-end' : 'flex-start',
                maxWidth: '85%',
                px: 1.5,
                py: 1,
                borderRadius: 2,
                bgcolor: role === 'user' ? 'action.selected' : 'action.hover',
            }}
        >
            {role === 'assistant' ? (
                <AiMarkdown text={content} />
            ) : (
                <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                    {label ?? content}
                </Typography>
            )}
        </Box>
    );
}

/** A circle that fills as the conversation fills the model's context, and spins while it is compacted. */
function ContextUsage({ usage, compacting }: { usage: number; compacting: boolean }) {
    const { t } = useTranslation();
    const percent = Math.min(100, Math.round(usage * 100));
    const size = 22;
    return (
        <Tooltip title={t('ai.chat.contextUsage', { percent })}>
            <Box sx={{ position: 'relative', display: 'inline-flex' }}>
                <CircularProgress
                    variant="determinate"
                    value={100}
                    size={size}
                    thickness={5}
                    sx={{ color: 'action.disabledBackground' }}
                />
                <CircularProgress
                    variant={compacting ? 'indeterminate' : 'determinate'}
                    value={percent}
                    size={size}
                    thickness={5}
                    color={usage >= compactOfferUsage ? 'warning' : 'primary'}
                    sx={{ position: 'absolute', left: 0 }}
                />
            </Box>
        </Tooltip>
    );
}

const withoutLast = (conversation: Conversation): Conversation => ({
    ...conversation,
    messages: conversation.messages.slice(0, -1),
});

const withMessage = (conversation: Conversation, entry: ChatEntry): Conversation => ({
    ...conversation,
    messages: [...conversation.messages, entry],
});

/**
 * The explain requests that a panel has asked about. A request is explained once, also when the panel that explained
 * it is mounted again with it, such as when the side panel shows its page again after another tab.
 */
const explainedTargets = new WeakSet<ExplainTarget>();

export default function AiChatPanel({ ai, models, uiLanguage, title, explainTarget }: Props) {
    const { t } = useTranslation();
    const provider = useMemo(() => ai.text('chat'), [ai]);
    const { outputLanguage } = models;
    const available = models.text?.state === 'available';
    const context = useMemo(() => ({ language: outputLanguage, title }), [outputLanguage, title]);
    const { text: reply, running, start, stop } = useAiTextStream();
    const [conversation, setConversation] = useState<Conversation>(emptyChatHistory);
    const conversationRef = useRef(conversation);
    /** How full the conversation leaves the model's context, as the last reply reported or compaction estimated. */
    const [usage, setUsage] = useState<AiContextUsage>();
    const usageRef = useRef(usage);
    const [autoCompact, setAutoCompact] = useState(true);
    const autoCompactRef = useRef(autoCompact);
    autoCompactRef.current = autoCompact;
    const [compacting, setCompacting] = useState(false);
    const compactionRef = useRef<Compaction>(undefined);
    const [problem, setProblem] = useState<ChatProblem>();
    /** The request awaiting its answer, which is the last entry. */
    const pendingRef = useRef<ChatEntry>(undefined);
    const [draft, setDraft] = useState('');
    const endRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        // Scroll methods return a promise in newer browsers, which an effect must not return.
        endRef.current?.scrollIntoView({ block: 'end' });
    }, [conversation, reply]);

    useEffect(() => () => compactionRef.current?.controller.abort(), []);

    const updateConversation = useCallback((next: Conversation) => {
        conversationRef.current = next;
        setConversation(next);
    }, []);

    const updateUsage = useCallback((next: AiContextUsage | undefined) => {
        usageRef.current = next;
        setUsage(next);
    }, []);

    /** Compacts the conversation. Resolves to undefined when it is too short to compact or compaction stopped. */
    const compact = useCallback(
        async (base: Conversation): Promise<CompactedChat<ChatEntry> | undefined> => {
            compactionRef.current?.controller.abort();
            const controller = new AbortController();
            const done = compactChat(base, usageRef.current, context, provider, controller.signal);
            compactionRef.current = { controller, done };
            setCompacting(true);
            try {
                const compacted = await done;
                return controller.signal.aborted ? undefined : compacted;
            } catch (error) {
                if (controller.signal.aborted) return undefined;
                asbError('ai', 'Failed to compact the conversation:', error);
                throw error;
            } finally {
                if (compactionRef.current?.controller === controller) {
                    compactionRef.current = undefined;
                    setCompacting(false);
                }
            }
        },
        [context, provider]
    );

    const compactConversation = useCallback(async () => {
        try {
            const compacted = await compact(conversationRef.current);
            if (!compacted) return;
            updateConversation(compacted.history);
            updateUsage(compacted.usage);
            setProblem(undefined);
        } catch (error) {
            setProblem({ kind: 'failed', error });
        }
    }, [compact, updateConversation, updateUsage]);

    const ask = useCallback(
        async (entry: ChatEntry, compactIfFull = true): Promise<void> => {
            // Compaction rewrites the conversation, so requests wait for it.
            if (compactionRef.current) await compactionRef.current.done.catch(() => undefined);
            const replaced = pendingRef.current;
            const previous = replaced ? withoutLast(conversationRef.current) : conversationRef.current;
            // A typed message the new request replaces goes back to the draft so that it can be sent again.
            if (replaced && replaced.label === undefined) setDraft((draft) => draft || replaced.content);
            const asked = withMessage(previous, entry);
            pendingRef.current = entry;
            setProblem(undefined);
            updateConversation(asked);
            const result = await start(provider, chatRequest(asked, context), updateUsage);
            if (pendingRef.current !== entry) return; // Replaced or cleared meanwhile

            if (result && 'response' in result && result.response.trim()) {
                pendingRef.current = undefined;
                updateConversation(withMessage(asked, { role: 'assistant', content: result.response }));
                const filled = usageRef.current;
                // Compacting now leaves room for the next message before the learner sends it.
                if (autoCompactRef.current && filled && filled.used >= filled.limit * fullChatUsage) {
                    void compactConversation();
                }
                return;
            }

            const unanswered = result && unansweredProblem(result);
            if (unanswered?.kind === 'full' && compactIfFull && autoCompactRef.current) {
                // The request stays in view while compaction makes room for it.
                const compacted = await compact(previous).catch(() => undefined);
                if (pendingRef.current !== entry) return;
                if (compacted) {
                    pendingRef.current = undefined;
                    updateConversation(compacted.history);
                    updateUsage(compacted.usage);
                    return ask(entry, false);
                }
            }

            // Stopped, failed or out of room: take the request back so that it can be made again.
            pendingRef.current = undefined;
            updateConversation(previous);
            if (entry.label === undefined) setDraft(entry.content);
            setProblem(unanswered);
        },
        [start, compact, compactConversation, provider, context, updateConversation, updateUsage]
    );

    useEffect(() => {
        if (!explainTarget || !available || explainedTargets.has(explainTarget)) return;
        explainedTargets.add(explainTarget);
        const { line, content, brief } = explainTarget.request;
        void ask({ role: 'user', content, brief, label: t('ai.chat.explainLabel', { line }) });
    }, [explainTarget, available, ask, t]);

    const send = useCallback(() => {
        const content = draft.trim();
        if (!content || running || compacting) return;
        setDraft('');
        void ask({ role: 'user', content });
    }, [draft, running, compacting, ask]);

    const handleNewConversation = useCallback(() => {
        pendingRef.current = undefined;
        stop();
        compactionRef.current?.controller.abort();
        updateConversation(emptyChatHistory);
        updateUsage(undefined);
        setProblem(undefined);
    }, [stop, updateConversation, updateUsage]);

    const used = usage ? usage.used / usage.limit : 0;
    const canCompact =
        !running &&
        !compacting &&
        (used >= compactOfferUsage || problem?.kind === 'full') &&
        compactionPoint(conversation) !== undefined;

    return (
        <Stack spacing={2}>
            {conversation.messages.length === 0 && (
                <Typography variant="body2" color="text.secondary">
                    {t('ai.chat.intro')}
                </Typography>
            )}
            <Stack spacing={1}>
                {conversation.messages.map((entry, i) => (
                    <Fragment key={i}>
                        {i > 0 && i === conversation.summarized && (
                            <Divider>
                                <Typography variant="caption" color="text.secondary">
                                    {t('ai.chat.summarized')}
                                </Typography>
                            </Divider>
                        )}
                        <Message {...entry} />
                    </Fragment>
                ))}
                {running && <Message role="assistant" content={reply || '…'} />}
            </Stack>
            {problem?.kind === 'full' && <Alert severity="warning">{t('ai.chat.full')}</Alert>}
            {problem?.kind === 'failed' && (
                <Alert severity="error">{aiErrorMessage(t, uiLanguage, outputLanguage, problem.error)}</Alert>
            )}
            <TextField
                multiline
                maxRows={6}
                placeholder={t('action.message')}
                value={draft}
                disabled={!available}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        send();
                    }
                }}
            />
            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
                {running ? (
                    <Button variant="outlined" onClick={stop}>
                        {t('action.stop')}
                    </Button>
                ) : (
                    <Button variant="contained" disabled={!draft.trim() || !available || compacting} onClick={send}>
                        {t('action.send')}
                    </Button>
                )}
                <ContextUsage usage={used} compacting={compacting} />
                {canCompact && <Button onClick={() => void compactConversation()}>{t('ai.chat.compact')}</Button>}
                <FormControlLabel
                    control={
                        <Checkbox
                            size="small"
                            checked={autoCompact}
                            onChange={(e) => setAutoCompact(e.target.checked)}
                        />
                    }
                    label={<Typography variant="body2">{t('ai.chat.autoCompact')}</Typography>}
                />
                <Button
                    disabled={conversation.messages.length === 0}
                    onClick={handleNewConversation}
                    sx={{ ml: 'auto' }}
                >
                    {t('ai.chat.newConversation')}
                </Button>
            </Stack>
            <div ref={endRef} />
        </Stack>
    );
}
