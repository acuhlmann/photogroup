import React, { useState, useCallback } from 'react';
import PropTypes from 'prop-types';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import QrCode2Rounded from '@mui/icons-material/QrCode2Rounded';
import Dialog from '@mui/material/Dialog';
import IconButton from '@mui/material/IconButton';
import CheckRounded from '@mui/icons-material/CheckRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import DeleteRounded from '@mui/icons-material/DeleteRounded';
import DownloadRounded from '@mui/icons-material/DownloadRounded';
import PlayCircleRounded from '@mui/icons-material/PlayCircleRounded';
import AudiotrackRounded from '@mui/icons-material/AudiotrackRounded';
import Logger from 'js-logger';

import { isReadyToSave } from '../gallery/saveRoom';
import { alreadyHave, useHaveChanges } from '../gallery/alreadyHave';
import { saveToDevice, savedWhereText } from '../gallery/saveToDevice';
import ChooseFolderButton from '../gallery/saveToChosenFolder';
import { canChooseFolder, replaceFailureMessage, replaceHint, replaceOriginal } from '../gallery/replaceOriginal';
import { keyOf, useArriving, usePreview, viewable } from '../gallery/mediaView';
import { useArrivingText, isSmallOnly } from '../gallery/arrivingText';
import MediaStage from '../gallery/MediaStage';
import { ALONE_SIDE, GRID_SIDE, useSmallImage } from '../gallery/smallImage';

import { removeLabel } from '../gallery/removeLabel';
import { selectedPhotos } from '../gallery/selection';
import { SelectRow, SelectionBar } from '../gallery/SelectionBar';
import Checkbox from '@mui/material/Checkbox';

// Loads with its code maker on first use.
const LightSend = React.lazy(() => import('../nearby/LightSend'));

/** "3 photos", "1 clip", "3 photos and 2 clips". */
export function countLabel(tiles) {
    const clips = tiles.filter(tile => tile.isVideo).length;
    const photos = tiles.length - clips;
    const parts = [];
    if (photos) parts.push(photos === 1 ? '1 photo' : `${photos} photos`);
    if (clips) parts.push(clips === 1 ? '1 clip' : `${clips} clips`);
    return parts.join(' and ');
}

/**
 * Where Save puts photos, said once. Where the browser has a save dialog
 * (Chrome on Android and computers), Save opens it, so the person picks the
 * folder and knows where to look. Elsewhere (iPhone) Save goes the phone's
 * own way, into the Photos app.
 */
function whereText(count) {
    return canChooseFolder() ? replaceHint(count) : savedWhereText(count);
}

/** Save these tiles, tracking whether it is busy; `onError` hears about failures. */
function useSave(tiles, roomId, onError) {
    const [busy, setBusy] = useState(false);
    const save = useCallback(() => {
        setBusy(true);
        // One photo with a save dialog: open it on this tap, so the person picks the folder.
        const saving = canChooseFolder() && tiles.length === 1
            ? replaceOriginal(tiles[0])
            : saveToDevice(tiles, { roomId });
        saving
            .catch(err => {
                if (err && (err.cancelled || err.name === 'SaveCancelled')) return;
                Logger.error('Simple save: ' + (err && err.message ? err.message : err));
                onError && onError(replaceFailureMessage(err) || "Couldn't save that. Try again in a moment.");
            })
            .finally(() => setBusy(false));
    }, [tiles, roomId, onError]);
    return [save, busy];
}

function SaveButton({ tile, roomId, onError }) {
    useHaveChanges();
    const [save, busy] = useSave([tile], roomId, onError);
    const ready = !tile.loading && isReadyToSave(tile);
    const have = alreadyHave(tile);
    return (
        <Button
            fullWidth
            size="large"
            variant={have ? 'outlined' : 'contained'}
            disabled={!ready || busy}
            onClick={save}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : have ? <CheckRounded /> : <DownloadRounded />}
            sx={{ textTransform: 'none', fontWeight: 600 }}
        >
            {busy ? 'Saving…' : have === 'shared' ? 'Yours' : have ? 'Saved' : 'Save'}
        </Button>
    );
}

function SimpleTile({ tile, master, roomId, onOpen, onError, onRemove, alone, selecting = false, checked = false, onCheck }) {
    const percent = useArriving(tile);
    const status = useArrivingText(tile, master, 'phone');
    const poster = usePreview(tile);
    const showImage = !tile.loading && tile.img;
    // Only the preview is here (Data saver, or you have the photo); a tap gets the photo.
    const previewOnly = !!tile.previewOnly;
    const canOpen = viewable(tile) || previewOnly;
    // A photo still being prepared or arriving shows its small preview, dimmed.
    // A 640 px copy, not the full photo: a phone would decode ~48 MB for each square.
    // A photo alone gets the whole width, so it shows in full.
    // Tiles are at most about half a phone wide; 640 px stays sharp on a 3x screen.
    // A photo alone is at most 480 px wide: a copy that size, not the whole photo either.
    const square = useSmallImage(showImage ? tile : null, alone ? ALONE_SIDE : GRID_SIDE);
    const picture = showImage ? (square || poster) : (tile.isVideo || previewOnly || tile.loading ? poster : null);
    const Icon = tile.isAudio ? AudiotrackRounded : PlayCircleRounded;
    return (
        <Stack spacing={1} data-testid="simple-tile">
            <ButtonBase
                // While selecting, a tap on the square selects it.
                onClick={selecting ? () => onCheck(tile) : previewOnly ? () => tile.loadFull?.() : onOpen}
                disabled={!selecting && !canOpen}
                role={selecting ? 'checkbox' : undefined}
                aria-checked={selecting ? checked : undefined}
                aria-label={selecting ? `Select ${tile.fileName || (tile.isVideo ? 'clip' : 'photo')}`
                    : previewOnly ? 'Get the full photo' : canOpen ? (tile.isVideo ? 'Play this clip' : 'Look at this photo') : undefined}
                sx={{
                    outline: selecting && checked ? '3px solid' : 'none',
                    outlineColor: 'primary.main',
                    outlineOffset: -3,
                    position: 'relative',
                    width: '100%',
                    aspectRatio: '1 / 1',
                    borderRadius: 2,
                    overflow: 'hidden',
                    bgcolor: 'action.hover',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 1,
                }}
            >
                {picture && (
                    <Box component="img" src={picture} alt={tile.fileName || (tile.isVideo ? 'Clip' : 'Photo')}
                        sx={{
                            position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: 'block',
                            // A clip still arriving shows its first frame, dimmed under the progress.
                            filter: tile.loading && !isSmallOnly(tile) ? 'brightness(0.55)' : 'none',
                        }} />
                )}
                {previewOnly ? (
                    <Typography variant="body2" sx={{ position: 'relative', color: picture ? '#fff' : 'text.secondary', fontWeight: 600 }}>
                        {['saved', 'device'].includes(alreadyHave(tile)) ? 'You have this. Tap to get it again' : 'Tap to get the photo'}
                    </Typography>
                ) : tile.loading ? (
                    <>
                        <CircularProgress variant={percent > 0 ? 'determinate' : 'indeterminate'} value={percent} size={40}
                            sx={{ position: 'relative', color: picture ? '#fff' : undefined }} />
                        <Typography variant="body2" sx={{ position: 'relative', color: picture ? '#fff' : 'text.secondary' }}>
                            {status}
                        </Typography>
                    </>
                ) : !showImage && (
                    <Icon sx={{
                        position: 'relative', fontSize: 56,
                        color: picture ? '#fff' : 'text.secondary',
                        filter: picture ? 'drop-shadow(0 1px 4px rgba(0,0,0,0.6))' : 'none',
                    }} />
                )}
                {selecting && (
                    <Checkbox checked={checked} tabIndex={-1} disableRipple data-testid="simple-select-box"
                        slotProps={{ input: { 'aria-hidden': true } }}
                        sx={{ position: 'absolute', top: 4, left: 4, p: 0.5, bgcolor: 'background.paper', borderRadius: 1,
                            '&:hover': { bgcolor: 'background.paper' } }} />
                )}
            </ButtonBase>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <SaveButton tile={tile} roomId={roomId} onError={onError} />
                {onRemove && (
                    <IconButton aria-label={removeLabel(tile)} onClick={() => onRemove(tile)} sx={{ flexShrink: 0 }}>
                        <DeleteRounded />
                    </IconButton>
                )}
            </Stack>
        </Stack>
    );
}

/** One photo or clip at a time, full screen, with a single Save button. Swipe to go on. */
function SimpleViewer({ tiles, index, onIndexChange, onClose, roomId, onError, master }) {
    const tile = tiles[index];
    const [lightSend, setLightSend] = useState(false);
    const go = useCallback(step => {
        const next = index + step;
        if (next >= 0 && next < tiles.length) onIndexChange(next);
    }, [index, tiles.length, onIndexChange]);

    if (!tile) return null;
    const sendable = !tile.loading && isReadyToSave(tile);
    return (
        <Dialog open fullScreen onClose={onClose}
            slotProps={{ paper: { sx: { bgcolor: '#000', color: '#fff' } } }}>
            <MediaStage tile={tile} neighbours={[tiles[index + 1], tiles[index - 1]]} onStep={go} hasPrev={index > 0} hasNext={index < tiles.length - 1}>
                <IconButton aria-label="Close" onClick={onClose}
                    sx={{ position: 'absolute', top: 12, right: 12, color: '#fff', bgcolor: 'rgba(0,0,0,0.5)' }}>
                    <CloseRounded />
                </IconButton>
                {tiles.length > 1 && (
                    <Typography variant="body2" sx={{ position: 'absolute', top: 20, left: 16, color: '#fff', textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>
                        {index + 1} of {tiles.length}
                    </Typography>
                )}
            </MediaStage>
            <Box sx={{ p: 2, pb: 'max(16px, env(safe-area-inset-bottom))', maxWidth: 420, width: '100%', mx: 'auto' }}>
                <SaveButton tile={tile} roomId={roomId} onError={onError} />
                <Typography variant="caption" component="p" sx={{ mt: 1, textAlign: 'center', color: 'rgba(255,255,255,0.7)' }}>
                    {whereText(1)}
                </Typography>
                {/* Its place stays while a photo is not ready, so the photo above
                    keeps its size when you swipe between photos. */}
                {master && (
                    <Button fullWidth size="small" startIcon={<QrCode2Rounded />} onClick={() => setLightSend(true)}
                        disabled={!sendable} aria-hidden={!sendable || undefined}
                        sx={{ mt: 0.5, textTransform: 'none', color: 'rgba(255,255,255,0.85)', visibility: sendable ? 'visible' : 'hidden' }}>
                        Send by camera
                    </Button>
                )}
            </Box>
            {lightSend && (
                <React.Suspense fallback={null}>
                    <LightSend master={master} tile={tile} open onClose={() => setLightSend(false)} />
                </React.Suspense>
            )}
        </Dialog>
    );
}

/**
 * The simple view of a room's photos and clips: big squares, each with one
 * Save button and a Remove button, and one button to save everything new at
 * once, with one line that says where it goes. "Select" lets a tap select
 * squares, with "Select all" and a bar to save or remove the selected ones.
 */
function SimpleGrid({ tiles: given, roomId, onError, onRemove, onRemoveMany, master }) {
    useHaveChanges();
    const [openKey, setOpenKey] = useState(null);
    // "Select" turns a tap on a square into select, for Save or Remove on several at once.
    const [selecting, setSelecting] = useState(false);
    const [checked, setChecked] = useState(() => new Set());
    // Other people's photos first; the ones this phone shared go last.
    const tiles = [...given.filter(tile => alreadyHave(tile) !== 'shared'), ...given.filter(tile => alreadyHave(tile) === 'shared')];
    const open = tiles.filter(viewable);
    const openIndex = open.findIndex(tile => keyOf(tile) === openKey);
    const fresh = tiles.filter(tile => !tile.loading && isReadyToSave(tile) && !alreadyHave(tile));
    const [saveAll, savingAll] = useSave(fresh, roomId, onError);
    const { chosen, ready, arriving } = selectedPhotos(tiles, checked, keyOf);
    const check = useCallback(tile => setChecked(before => {
        const next = new Set(before);
        const key = keyOf(tile);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    }), []);
    const stopSelecting = () => {
        setSelecting(false);
        setChecked(new Set());
    };
    const canSelect = master && tiles.length > 1;

    if (!tiles.length) {
        return (
            <Typography variant="h6" component="p" sx={{ textAlign: 'center', color: 'text.secondary', py: 6, px: 2, fontWeight: 500 }}>
                No photos or clips yet. When anyone here adds one, it shows up on every phone.
            </Typography>
        );
    }

    return (
        <Box>
            <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', mb: fresh.length > 1 ? 0.5 : 2 }}>
                <Typography variant="h6" component="h2" sx={{ flex: 1, fontWeight: 600, minWidth: 'max-content' }}>
                    {countLabel(tiles)}
                </Typography>
                {canSelect && !selecting && (
                    <Button size="large" onClick={() => setSelecting(true)} sx={{ textTransform: 'none', fontWeight: 600 }}>
                        Select
                    </Button>
                )}
                {/* The one room-wide save. To pick some, open a photo and swipe. */}
                {fresh.length > 1 && canChooseFolder() && (
                    // One save dialog per photo; it opens where the last one went.
                    <ChooseFolderButton tiles={fresh} device="phone" size="large" variant="contained"
                        label={`Save all ${fresh.length} new`} />
                )}
                {fresh.length > 1 && !canChooseFolder() && (
                    <Button variant="contained" size="large" onClick={saveAll} disabled={savingAll}
                        startIcon={savingAll ? <CircularProgress size={16} color="inherit" /> : <DownloadRounded />}
                        sx={{ textTransform: 'none', fontWeight: 600 }}>
                        {savingAll ? 'Saving…' : `Save all ${fresh.length} new`}
                    </Button>
                )}
            </Stack>
            {fresh.length > 1 && (
                <Typography variant="body2" data-testid="saved-where" sx={{ color: 'text.secondary', textAlign: 'right', mb: 2 }}>
                    {whereText(fresh.length)}
                </Typography>
            )}
            {selecting && canSelect && (
                <SelectRow total={tiles.length} count={chosen.length}
                    onAll={on => setChecked(on ? new Set(tiles.map(keyOf)) : new Set())}>
                    <Button size="small" onClick={stopSelecting} sx={{ ml: 'auto', textTransform: 'none' }}>Done</Button>
                </SelectRow>
            )}
            {/* A single photo or clip gets the whole width. */}
            <Box sx={{
                display: 'grid',
                gridTemplateColumns: tiles.length === 1 ? '1fr'
                    : { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(3, minmax(0, 1fr))', lg: 'repeat(4, minmax(0, 1fr))' },
                maxWidth: tiles.length === 1 ? 480 : 'none',
                gap: 2,
                // Room for the bar at the bottom while photos are selected.
                pb: chosen.length ? 14 : 3,
            }}>
                {tiles.map(tile => (
                    <SimpleTile key={keyOf(tile)} tile={tile} master={master} roomId={roomId} onError={onError} onRemove={onRemove} alone={tiles.length === 1}
                        selecting={selecting && canSelect} checked={checked.has(keyOf(tile))} onCheck={check}
                        onOpen={() => setOpenKey(keyOf(tile))} />
                ))}
            </Box>
            {selecting && canSelect && chosen.length > 0 && (
                <SelectionBar count={chosen.length} ready={ready} arriving={arriving} chosen={chosen} master={master}
                    onClear={() => setChecked(new Set())} onRemove={onRemoveMany} />
            )}
            {openIndex > -1 && (
                <SimpleViewer tiles={open} index={openIndex} roomId={roomId} onError={onError} master={master}
                    onIndexChange={index => setOpenKey(keyOf(open[index]))}
                    onClose={() => setOpenKey(null)} />
            )}
        </Box>
    );
}

SimpleGrid.propTypes = {
    tiles: PropTypes.array.isRequired,
    master: PropTypes.object,
    roomId: PropTypes.string,
    onError: PropTypes.func,
    onRemove: PropTypes.func,
    onRemoveMany: PropTypes.func,
};

export default SimpleGrid;
