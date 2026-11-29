import React, { useEffect, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import CloudDownloadRounded from '@mui/icons-material/CloudDownloadRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import DeleteRounded from '@mui/icons-material/DeleteRounded';
import Logger from 'js-logger';
import { saveToDevice, savedWhereText } from './saveToDevice';
import { notIncludedText } from './selection';
import { keyOf } from './mediaView';
import { REMOVE_FOR_ALL, removeManyTitle } from './removeLabel';

// Selecting several photos, in every mode: "Select all" above the photos,
// and a bar at the bottom of the screen to save or remove the selected ones.

const muted = { color: 'text.secondary' };

/** Above the photos: select all the photos shown, or (with `rated`) the rated ones. */
export function SelectRow({ total, count, rated = 0, allRatedOn = true, onAll, onRated, children }) {
    const all = total > 0 && count === total;
    return (
        <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', px: 0.5, mb: 0.5 }}>
            <FormControlLabel
                control={<Checkbox size="small" checked={all} indeterminate={count > 0 && !all}
                    onChange={() => onAll(!all)} />}
                label={<Typography variant="body2">Select all {total}</Typography>}
                sx={{ mr: 0 }} />
            {rated > 0 && !allRatedOn && onRated && (
                <Button size="small" onClick={onRated} sx={{ textTransform: 'none' }}>
                    Select rated photos ({rated})
                </Button>
            )}
            {children}
        </Stack>
    );
}

SelectRow.propTypes = {
    total: PropTypes.number.isRequired,
    count: PropTypes.number.isRequired,
    rated: PropTypes.number,
    allRatedOn: PropTypes.bool,
    onAll: PropTypes.func.isRequired,
    onRated: PropTypes.func,
    children: PropTypes.node,
};

/**
 * Asks before several photos go out of the room. `onRemove` gets the photos
 * and resolves to true when they went; the dialog stays open on false, with
 * a line that says so, for another try.
 */
export function RemoveDialog({ open, tiles, title, text = REMOVE_FOR_ALL, confirm, onRemove, onClose }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        if (open) { setBusy(false); setError(''); }
    }, [open]);
    const go = async () => {
        setBusy(true);
        setError('');
        const removed = await Promise.resolve(onRemove(tiles)).catch(() => false);
        setBusy(false);
        if (removed === false) setError('Could not remove the photos. Try again.');
        else onClose(true);
    };
    const count = tiles.length;
    return (
        <Dialog open={open} onClose={() => !busy && onClose(false)} maxWidth="xs" fullWidth aria-labelledby="remove-photos-title">
            <DialogTitle id="remove-photos-title">{title || removeManyTitle(count)}</DialogTitle>
            <DialogContent>
                <Typography variant="body2" data-testid="remove-warning">{text}</Typography>
                {error && <Typography variant="body2" role="alert" sx={{ color: 'error.main', mt: 1.5 }}>{error}</Typography>}
            </DialogContent>
            <DialogActions>
                <Button onClick={() => onClose(false)} disabled={busy}>Cancel</Button>
                <Button color="error" variant="contained" onClick={go} disabled={busy || !count}>
                    {busy ? 'Removing…' : (confirm || `Remove ${count}`)}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

RemoveDialog.propTypes = {
    open: PropTypes.bool.isRequired,
    tiles: PropTypes.array.isRequired,
    title: PropTypes.string,
    text: PropTypes.string,
    confirm: PropTypes.string,
    onRemove: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
};

/**
 * At the bottom of the screen while photos are selected: how many, one Save
 * for all of them and where they go, and one Remove. Saving goes the way a
 * single Save goes on this device: the share sheet, one download each, or
 * one zip. Remove asks first, then takes all selected photos (also the ones
 * still arriving) out of the room for everyone.
 */
export function SelectionBar({ count, ready, arriving, chosen, master, onClear, onRemove, inline = false }) {
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(0);
    const [asking, setAsking] = useState(false);
    // A different selection is a new save.
    const which = ready.map(keyOf).join('\n');
    const current = useRef(which);
    useEffect(() => {
        current.current = which;
        setSaved(0);
    }, [which]);
    const save = () => {
        setSaving(true);
        const started = which;
        const count = ready.length;
        saveToDevice(ready, { roomId: master.service && master.service.id })
            // A save of a selection that changed meanwhile says nothing about this one.
            .then(result => {
                if (current.current === started) setSaved(result === 'cancelled' ? 0 : count);
            })
            .catch(err => Logger.error('save selected: ' + (err && err.message ? err.message : err)))
            .finally(() => setSaving(false));
    };
    const where = saved ? savedWhereText(saved, { done: true }) : (ready.length ? savedWhereText(ready.length) : '');
    const note = [where, notIncludedText(arriving)].filter(Boolean).join(' ');
    let label = `Save ${ready.length}`;
    if (saving) label = 'Saving…';
    else if (saved) label = 'Saved';
    const removable = chosen || [];
    return (
        <Paper elevation={inline ? 0 : 8} role="region" aria-label="Selected photos" data-testid="selection-bar"
            // Inline: at the end of a dialog, which sits over a fixed bar.
            sx={inline ? { width: '100%', px: 1.5, py: 1 } : { position: 'fixed', zIndex: 'appBar', left: '50%', transform: 'translateX(-50%)',
                bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))', width: 'min(560px, calc(100vw - 24px))',
                px: 1.5, py: 1, borderRadius: 2 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Typography variant="body2" sx={{ fontWeight: 600, flex: 1, minWidth: 0 }} role="status">{count} selected</Typography>
                <Button variant="contained" size="small" startIcon={<CloudDownloadRounded />}
                    disabled={!ready.length || saving} onClick={save} sx={{ flexShrink: 0 }}>
                    {label}
                </Button>
                {onRemove && (
                    <Button variant="outlined" color="error" size="small" startIcon={<DeleteRounded />}
                        disabled={!removable.length} onClick={() => setAsking(true)} sx={{ flexShrink: 0 }}>
                        Remove {removable.length}
                    </Button>
                )}
                <IconButton size="small" aria-label="Clear the selection" onClick={onClear}>
                    <CloseRounded fontSize="small" />
                </IconButton>
            </Stack>
            {note && <Typography variant="caption" component="div" sx={{ ...muted, mt: 0.5 }}>{note}</Typography>}
            {onRemove && (
                <RemoveDialog open={asking} tiles={removable} onRemove={onRemove}
                    onClose={removed => {
                        setAsking(false);
                        if (removed) onClear();
                    }} />
            )}
        </Paper>
    );
}

SelectionBar.propTypes = {
    count: PropTypes.number.isRequired,
    ready: PropTypes.array.isRequired,
    arriving: PropTypes.number.isRequired,
    chosen: PropTypes.array,
    master: PropTypes.object.isRequired,
    onClear: PropTypes.func.isRequired,
    onRemove: PropTypes.func,
    inline: PropTypes.bool,
};
