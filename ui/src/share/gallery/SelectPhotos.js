import React, { useState } from 'react';
import PropTypes from 'prop-types';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import Checkbox from '@mui/material/Checkbox';
import ButtonBase from '@mui/material/ButtonBase';
import IconButton from '@mui/material/IconButton';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import CloseRounded from '@mui/icons-material/CloseRounded';
import PlayCircleRounded from '@mui/icons-material/PlayCircleRounded';
import AudiotrackRounded from '@mui/icons-material/AudiotrackRounded';
import { keyOf, usePreview } from './mediaView';
import { useSmallImage } from './smallImage';
import { selectedPhotos, toggleSelection } from './selection';
import { SelectRow, SelectionBar } from './SelectionBar';

export const SELECT_PHOTOS_TITLE = 'Select photos';

function Row({ tile, checked, onCheck }) {
    const poster = usePreview(tile);
    const small = useSmallImage(tile.isImage && !tile.loading ? tile : null);
    const picture = small || poster;
    const Icon = tile.isAudio ? AudiotrackRounded : PlayCircleRounded;
    const name = tile.fileName || (tile.isVideo ? 'Clip' : 'Photo');
    return (
        <ButtonBase role="checkbox" aria-checked={checked} aria-label={name} data-testid="select-photo-row"
            onClick={event => onCheck(tile, event.shiftKey)}
            sx={{ width: '100%', justifyContent: 'flex-start', gap: 1, px: 0.5, py: 0.5, borderRadius: 1,
                bgcolor: checked ? 'action.selected' : 'transparent', textAlign: 'left' }}>
            <Checkbox size="small" checked={checked} tabIndex={-1} disableRipple sx={{ p: 0.5 }}
                slotProps={{ input: { 'aria-hidden': true } }} />
            <Box sx={{ position: 'relative', width: 48, height: 48, flexShrink: 0, borderRadius: 1, overflow: 'hidden',
                bgcolor: 'action.hover', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {picture && <Box component="img" src={picture} alt="" sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
                {!picture && !tile.isImage && <Icon sx={{ color: 'text.secondary' }} />}
            </Box>
            <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" noWrap>{name}</Typography>
                <Typography variant="caption" noWrap component="div" sx={{ color: 'text.secondary' }}>
                    {[tile.fileSize, tile.loading ? 'arriving' : ''].filter(Boolean).join(' · ')}
                </Typography>
            </Box>
        </ButtonBase>
    );
}

/**
 * Geek mode's way to select photos, since its map has no list: every photo
 * in the room with a box, "Select all", and the same Save and Remove as
 * the other modes' selection bar. Opened from the room menu.
 */
export default function SelectPhotos({ master, tiles, onRemoveMany, onClose }) {
    const theme = useTheme();
    const phone = useMediaQuery(theme.breakpoints.down('sm'));
    const [checked, setChecked] = useState(() => new Set());
    const [anchor, setAnchor] = useState(null);
    const keys = tiles.map(keyOf);
    const { chosen, ready, arriving } = selectedPhotos(tiles, checked, keyOf);
    const check = (tile, range) => {
        const key = keyOf(tile);
        setChecked(before => toggleSelection(before, keys, key, { range, anchor }));
        setAnchor(key);
    };
    return (
        <Dialog open onClose={onClose} fullScreen={phone} maxWidth="sm" fullWidth aria-labelledby="select-photos-title">
            <DialogTitle id="select-photos-title" sx={{ pr: 6 }}>
                {SELECT_PHOTOS_TITLE}
                <IconButton aria-label="Close" onClick={onClose} sx={{ position: 'absolute', top: 8, right: 8 }}>
                    <CloseRounded />
                </IconButton>
            </DialogTitle>
            <DialogContent dividers sx={{ px: 1.5 }}>
                {tiles.length === 0 ? (
                    <Typography variant="body2" sx={{ color: 'text.secondary', py: 2, textAlign: 'center' }}>
                        No photos in the room.
                    </Typography>
                ) : (
                    <>
                        <SelectRow total={tiles.length} count={chosen.length}
                            onAll={on => setChecked(on ? new Set(keys) : new Set())} />
                        <Stack spacing={0.25}>
                            {tiles.map(tile => (
                                <Row key={keyOf(tile)} tile={tile} checked={checked.has(keyOf(tile))} onCheck={check} />
                            ))}
                        </Stack>
                    </>
                )}
            </DialogContent>
            {chosen.length > 0 && (
                <SelectionBar inline count={chosen.length} ready={ready} arriving={arriving} chosen={chosen} master={master}
                    onClear={() => setChecked(new Set())} onRemove={onRemoveMany} />
            )}
        </Dialog>
    );
}

SelectPhotos.propTypes = {
    master: PropTypes.object.isRequired,
    tiles: PropTypes.array.isRequired,
    onRemoveMany: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
};
