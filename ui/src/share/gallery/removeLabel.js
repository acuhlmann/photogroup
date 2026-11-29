/**
 * The name of the Remove button, the same in every mode. Remove takes the
 * photo out of the room for everyone, so the button names the photo.
 */
export function removeLabel(tile) {
    return `Remove ${(tile && tile.fileName) || 'photo'}`;
}

/** "Remove 3 photos?": the question before several photos go. */
export function removeManyTitle(count) {
    return count === 1 ? 'Remove 1 photo?' : `Remove ${count} photos?`;
}

/** What Remove does to the room, said the same way for some photos and for all. */
export const REMOVE_FOR_ALL = 'They go out of the room for all people in it. You cannot undo this. '
    + 'Photos that people saved on their phones stay there.';

/** "Remove all photos": only the person who started the room sees it, in the room menu. */
export const REMOVE_ALL_TITLE = 'Remove all photos';

/** "Ana removed all photos from the room." for the others; "You removed …" for the one who did. */
export function clearedText(cleared, myPeerId) {
    const byMe = cleared?.peerId && cleared.peerId === myPeerId;
    return `${byMe ? 'You' : (cleared?.name || 'Someone')} removed all photos from the room.`;
}

/** What "Remove all photos" does, said before it goes. */
export function removeAllText(count) {
    if (!count) return 'There are no photos in the room now.';
    const what = count === 1 ? 'The 1 photo goes' : `All ${count} photos go`;
    return `${what} out of the room for all people in it. The room stays, and people can add new photos. `
        + 'You cannot undo this. Photos that people saved on their phones stay there.';
}
