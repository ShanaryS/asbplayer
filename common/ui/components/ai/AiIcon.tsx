import SvgIcon from '@mui/material/SvgIcon';
import type { SvgIconProps } from '@mui/material/SvgIcon';

/**
 * Marks AI features. Two sparkles whose points end on whole pixels stay sharp at small sizes, where icons with
 * finer details blur.
 */
export default function AiIcon(props: SvgIconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M10 5C10 10 14 14 19 14C14 14 10 18 10 23C10 18 6 14 1 14C6 14 10 10 10 5Z" />
            <path d="M19 1C19 3.5 20.5 5 23 5C20.5 5 19 6.5 19 9C19 6.5 17.5 5 15 5C17.5 5 19 3.5 19 1Z" />
        </SvgIcon>
    );
}
