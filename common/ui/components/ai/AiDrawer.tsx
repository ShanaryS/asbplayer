import Box from '@mui/material/Box';
import Drawer from '@project/common/ui/components/Drawer';
import type { AiClient } from '@project/common/ai';
import { bcp47Language } from '@project/common/ai';
import AiModelsNotice from '@project/common/ui/components/ai/AiModelsNotice';
import { useAiModels } from '@project/common/ui/hooks/use-ai-models';

interface Props {
    open: boolean;
    /** Whether the drawer can be closed, which it cannot when it fills the extension's side panel. */
    showBackButton: boolean;
    drawerWidth?: number;
    ai: AiClient;
    /** The user's UI language in asbplayer's format, which AI responses are written in. */
    language: string;
    onClose: () => void;
}

/** Hosts the AI features that need their own UI. Shared by the app and the extension side panel. */
export default function AiDrawer({ open, showBackButton, drawerWidth, ai, language, onClose }: Props) {
    const uiLanguage = bcp47Language(language);
    const models = useAiModels(ai, uiLanguage);

    return (
        <Drawer open={open} showBackButton={showBackButton} label="AI" drawerWidth={drawerWidth} onClose={onClose}>
            <Box sx={{ p: 2, overflowY: 'auto' }}>
                <AiModelsNotice ai={ai} models={models} uiLanguage={uiLanguage} />
            </Box>
        </Drawer>
    );
}
