import React, { useState } from 'react';
import PropTypes from 'prop-types';
import Logger from 'js-logger';

import ButtonBase from '@mui/material/ButtonBase';
import Box from '@mui/material/Box';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Divider from '@mui/material/Divider';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import Button from '@mui/material/Button';
import ExpandMoreRounded from '@mui/icons-material/ExpandMoreRounded';
import EditRounded from '@mui/icons-material/EditRounded';
import ShieldOutlined from '@mui/icons-material/ShieldOutlined';
import LogoutRounded from '@mui/icons-material/LogoutRounded';
import LockRounded from '@mui/icons-material/LockRounded';
import PersonOutlineRounded from '@mui/icons-material/PersonOutlineRounded';
import QrCodeScannerRounded from '@mui/icons-material/QrCodeScannerRounded';
import QrCode2Rounded from '@mui/icons-material/QrCode2Rounded';
import SyncAltRounded from '@mui/icons-material/SyncAltRounded';
import GraphicEqRounded from '@mui/icons-material/GraphicEqRounded';
import FeedbackOutlined from '@mui/icons-material/FeedbackOutlined';
import DeleteSweepRounded from '@mui/icons-material/DeleteSweepRounded';
import ChecklistRounded from '@mui/icons-material/ChecklistRounded';

import RoomPrivacy from '../RoomPrivacy';
import LightReceive, { RECEIVE_TITLE } from '../nearby/LightReceive';
import { RoomLightSend, SEND_MANY_TITLE } from '../nearby/LightSendMany';
import { useServerAway } from '../nearby/ServerAwayBar';
import { readMode } from '../uiMode';
import DirectLinkDialog, { LINK_TITLE } from '../nearby/DirectLinkDialog';
import NotesBySound, { NOTES_TITLE } from '../nearby/NotesBySound';
import { canLinkDirectly } from '../nearby/directConnect';
import { canListen, canPlaySound } from '../nearby/soundModem';
import { leaveRoomNotice } from '../roomNotice';
import { dropRoomSubscription } from '../pushNotices';
import { roomCryptoKey } from '../privateRoom';
import { sealText } from '../security/roomKey';
import ProblemReport, { REPORT_TITLE } from '../report/ProblemReport';
import { NICKNAME_KEY, MAX_NAME, NAME_ERROR, saveMyName } from './PeerNameField';
import { RemoveDialog } from '../gallery/SelectionBar';
import { REMOVE_ALL_TITLE, removeAllText } from '../gallery/removeLabel';
import { SELECT_PHOTOS_TITLE } from '../gallery/SelectPhotos';

export const ROOM_NAME_MAX = 60;
const GO_BACK = 'To go back, open it under Your rooms.';
export const LEFT_ROOM = 'You left the room. ' + GO_BACK;
const ALL_SEE_NAME = 'All people in the room see this name.';

function savedNickname() {
    try {
        return localStorage.getItem(NICKNAME_KEY) || '';
    } catch {
        return '';
    }
}

/** Give the room a name everyone in it sees, or clear it. */
function RoomNameDialog({ master, open, name, onClose }) {
    const [value, setValue] = useState(name);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const save = async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
            // A private room's name is sealed, so the server can't read it.
            const key = await roomCryptoKey();
            const plain = value.trim();
            const sealed = key && plain ? await sealText(key, plain) : plain;
            const settings = await master.service.updateRoomSettings({ name: sealed });
            master.emitter.emit('roomSettings', settings);
            onClose();
        } catch (err) {
            Logger.warn('room name: ' + err);
            setError('Could not change the name. Try again.');
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth aria-labelledby="room-name-title"
            slotProps={{ transition: { onEnter: () => { setValue(name); setError(''); } } }}>
            <form onSubmit={save}>
                <DialogTitle id="room-name-title">Name the room</DialogTitle>
                <DialogContent>
                    <TextField
                        autoFocus
                        fullWidth
                        margin="dense"
                        label="Room name"
                        placeholder="For example: Anna's birthday"
                        value={value}
                        onChange={event => setValue(event.target.value)}
                        slotProps={{ htmlInput: { maxLength: ROOM_NAME_MAX } }}
                        error={!!error}
                        helperText={error || ALL_SEE_NAME}
                    />
                </DialogContent>
                <DialogActions>
                    <Button onClick={onClose} disabled={busy}>Cancel</Button>
                    <Button type="submit" variant="contained" disabled={busy}>Save</Button>
                </DialogActions>
            </form>
        </Dialog>
    );
}

RoomNameDialog.propTypes = {
    master: PropTypes.object.isRequired,
    open: PropTypes.bool.isRequired,
    name: PropTypes.string.isRequired,
    onClose: PropTypes.func.isRequired,
};

/** What the room calls this person. It is here in every mode, next to the room's name. */
function YourNameDialog({ master, open, onClose }) {
    const [value, setValue] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const save = async (event) => {
        event.preventDefault();
        if (!value.trim()) return;
        setBusy(true);
        setError('');
        try {
            await saveMyName(master, value);
            onClose();
        } catch (err) {
            Logger.warn('your name: ' + err);
            setError(NAME_ERROR);
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth aria-labelledby="your-name-title"
            slotProps={{ transition: { onEnter: () => { setValue(savedNickname()); setError(''); } } }}>
            <form onSubmit={save}>
                <DialogTitle id="your-name-title">Your name</DialogTitle>
                <DialogContent>
                    <TextField
                        autoFocus
                        fullWidth
                        margin="dense"
                        label="Your name"
                        placeholder="Ana"
                        value={value}
                        onChange={event => setValue(event.target.value)}
                        slotProps={{ htmlInput: { maxLength: MAX_NAME } }}
                        error={!!error}
                        helperText={error || ALL_SEE_NAME}
                    />
                </DialogContent>
                <DialogActions>
                    <Button onClick={onClose} disabled={busy}>Cancel</Button>
                    <Button type="submit" variant="contained" disabled={busy || !value.trim()}>Save</Button>
                </DialogActions>
            </form>
        </Dialog>
    );
}

YourNameDialog.propTypes = {
    master: PropTypes.object.isRequired,
    open: PropTypes.bool.isRequired,
    onClose: PropTypes.func.isRequired,
};

/**
 * The room's name at the top of the page, in every mode. It opens the
 * things you do to the room itself: name it, see what the server keeps,
 * and leave it, and what the room calls you.
 */
export default function RoomMenu({ master, name, label, isPrivate = false, missingKey = false }) {
    const [anchor, setAnchor] = useState(null);
    const [naming, setNaming] = useState(false);
    const [namingMe, setNamingMe] = useState(false);
    const [privacy, setPrivacy] = useState(false);
    const [byCamera, setByCamera] = useState(false);
    const [directLink, setDirectLink] = useState(false);
    const [bySound, setBySound] = useState(false);
    const [sendByCamera, setSendByCamera] = useState(false);
    const [reporting, setReporting] = useState(false);
    const [clearing, setClearing] = useState(null);
    const away = useServerAway(master);
    const geek = readMode() === 'geek';
    // Only the browser that started the room may remove all its photos at once.
    const creator = !!master.service?.isCreator;
    const roomPhotos = () => master.roomPhotos?.all?.() || [];

    const pick = (action) => () => {
        setAnchor(null);
        action();
    };

    const leave = async () => {
        leaveRoomNotice(LEFT_ROOM);
        // Off this room's list first: a person who left should not be told
        // about the photos others go on adding to it. Awaited, because the
        // reload that follows would otherwise cut the request off.
        await dropRoomSubscription({ service: master.service });
        master.leaveRoomAndReload();
    };

    return (
        <>
            <ButtonBase
                aria-label={`Room: ${label}. Room menu`}
                aria-haspopup="menu"
                aria-expanded={anchor ? 'true' : undefined}
                onClick={event => setAnchor(event.currentTarget)}
                sx={{
                    minWidth: 0,
                    maxWidth: '100%',
                    gap: 0.25,
                    px: 0.75,
                    ml: -0.75,
                    py: 0.25,
                    borderRadius: '6px',
                    justifyContent: 'flex-start',
                    color: name ? 'text.primary' : 'text.secondary',
                    '&:hover': { backgroundColor: 'var(--accent-soft)' },
                }}
            >
                <Box component="span" sx={{
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    fontWeight: 600, fontSize: { xs: '0.98rem', sm: '0.85rem' }, lineHeight: 1.25,
                }}>
                    {label}
                </Box>
                {isPrivate && <LockRounded aria-label="Private room" sx={{ fontSize: 15, flexShrink: 0, ml: 0.25 }} />}
                <ExpandMoreRounded sx={{ fontSize: 18, flexShrink: 0 }} />
            </ButtonBase>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
                <MenuItem onClick={pick(() => setNaming(true))} disabled={missingKey}>
                    <ListItemIcon><EditRounded fontSize="small" /></ListItemIcon>
                    <ListItemText primary={name ? 'Change the name' : 'Name the room'} />
                </MenuItem>
                <MenuItem onClick={pick(() => setNamingMe(true))}>
                    <ListItemIcon><PersonOutlineRounded fontSize="small" /></ListItemIcon>
                    <ListItemText primary="Your name" secondary={savedNickname() || master.device || undefined} />
                </MenuItem>
                <MenuItem onClick={pick(() => setPrivacy(true))}>
                    <ListItemIcon><ShieldOutlined fontSize="small" /></ListItemIcon>
                    <ListItemText primary="Privacy" />
                </MenuItem>
                {/* The other modes select on their list of photos; the geek map has none. */}
                {geek && (
                    <MenuItem onClick={pick(() => master.emitter.emit('selectPhotos'))}>
                        <ListItemIcon><ChecklistRounded fontSize="small" /></ListItemIcon>
                        <ListItemText primary={SELECT_PHOTOS_TITLE} secondary="To save or remove several at once" />
                    </MenuItem>
                )}
                {creator && (
                    <MenuItem onClick={pick(() => setClearing(roomPhotos()))} disabled={away}>
                        <ListItemIcon><DeleteSweepRounded fontSize="small" color="error" /></ListItemIcon>
                        <ListItemText primary={REMOVE_ALL_TITLE} secondary="You started this room" />
                    </MenuItem>
                )}
                <MenuItem onClick={pick(() => setSendByCamera(true))} disabled={missingKey}>
                    <ListItemIcon><QrCode2Rounded fontSize="small" /></ListItemIcon>
                    <ListItemText primary={SEND_MANY_TITLE} secondary="To another phone, with no network" />
                </MenuItem>
                {!!navigator.mediaDevices?.getUserMedia && (
                    <MenuItem onClick={pick(() => setByCamera(true))} disabled={missingKey}>
                        <ListItemIcon><QrCodeScannerRounded fontSize="small" /></ListItemIcon>
                        <ListItemText primary={RECEIVE_TITLE} secondary="From another phone, with no network" />
                    </MenuItem>
                )}
                {/* With no server, the bar under the header offers the link. Here it is for geek mode. */}
                {geek && !away && canLinkDirectly() && !!master.nearbyLinks && (
                    <MenuItem onClick={pick(() => setDirectLink(true))} disabled={missingKey}>
                        <ListItemIcon><SyncAltRounded fontSize="small" /></ListItemIcon>
                        <ListItemText primary={LINK_TITLE} secondary="With two codes and no server" />
                    </MenuItem>
                )}
                {(geek || away) && (canPlaySound() || canListen()) && !!master.nearbyNotes && (
                    <MenuItem onClick={pick(() => setBySound(true))}>
                        <ListItemIcon><GraphicEqRounded fontSize="small" /></ListItemIcon>
                        <ListItemText primary={NOTES_TITLE} secondary="Names and star ratings, with no network" />
                    </MenuItem>
                )}
                <MenuItem onClick={pick(() => setReporting(true))}>
                    <ListItemIcon><FeedbackOutlined fontSize="small" /></ListItemIcon>
                    <ListItemText primary={REPORT_TITLE} secondary="With the app log, no photos" />
                </MenuItem>
                <Divider />
                <MenuItem onClick={pick(leave)}>
                    <ListItemIcon><LogoutRounded fontSize="small" /></ListItemIcon>
                    <ListItemText primary="Leave the room" secondary={GO_BACK} />
                </MenuItem>
            </Menu>
            <RoomNameDialog master={master} open={naming} name={name} onClose={() => setNaming(false)} />
            <YourNameDialog master={master} open={namingMe} onClose={() => setNamingMe(false)} />
            <RoomPrivacy master={master} open={privacy} onClose={() => setPrivacy(false)} />
            {byCamera && <LightReceive master={master} open onClose={() => setByCamera(false)} />}
            {sendByCamera && <RoomLightSend master={master} onClose={() => setSendByCamera(false)} />}
            {directLink && <DirectLinkDialog master={master} open onClose={() => setDirectLink(false)} />}
            {bySound && <NotesBySound master={master} open onClose={() => setBySound(false)} />}
            {clearing && (
                <RemoveDialog open tiles={clearing} title={`${REMOVE_ALL_TITLE}?`} text={removeAllText(clearing.length)}
                    confirm="Remove all"
                    onRemove={() => master.service.clearRoom().then(() => true, err => {
                        Logger.warn('clearRoom: ' + err);
                        return false;
                    })}
                    onClose={() => setClearing(null)} />
            )}
            {reporting && <ProblemReport master={master} open inRoom isPrivate={isPrivate} roomName={name}
                onClose={() => setReporting(false)} />}
        </>
    );
}

RoomMenu.propTypes = {
    master: PropTypes.object.isRequired,
    name: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
    isPrivate: PropTypes.bool,
    missingKey: PropTypes.bool,
};
