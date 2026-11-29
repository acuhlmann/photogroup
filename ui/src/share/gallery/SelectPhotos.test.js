import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SelectPhotos from './SelectPhotos';

vi.mock('./saveToDevice', async original => ({ ...(await original()), saveToDevice: vi.fn(() => Promise.resolve('saved')), saveWay: () => 'download' }));

const master = { emitter: { on: () => {}, removeListener: () => {}, emit: () => {} }, service: { id: 'room' } };
const tile = key => ({ infoHash: key, fileName: key + '.jpg', fileSize: '1 MB', isImage: true, img: 'blob:' + key });

let root;
let div;
afterEach(() => {
    if (root) act(() => root.unmount());
    if (div) div.remove();
    root = null;
    div = null;
});

describe('SelectPhotos', () => {
    it('lists the room photos, selects all and removes them', async () => {
        const tiles = [tile('a'), tile('b')];
        const onRemoveMany = vi.fn(() => Promise.resolve(true));
        div = document.createElement('div');
        document.body.appendChild(div);
        root = createRoot(div);
        act(() => root.render(<SelectPhotos master={master} tiles={tiles} onRemoveMany={onRemoveMany} onClose={() => {}} />));
        const dialog = document.querySelector('[aria-labelledby="select-photos-title"]');
        expect(dialog.querySelectorAll('[data-testid="select-photo-row"]').length).toBe(2);
        act(() => dialog.querySelector('[aria-label="b.jpg"]').click());
        const bar = () => dialog.querySelector('[data-testid="selection-bar"]');
        expect(bar().textContent).toContain('1 selected');
        act(() => dialog.querySelector('input[type="checkbox"]').click());
        expect(bar().textContent).toContain('2 selected');
        act(() => Array.from(bar().querySelectorAll('button')).find(button => button.textContent === 'Remove 2').click());
        const ask = document.querySelector('[aria-labelledby="remove-photos-title"]');
        await act(async () => Array.from(ask.querySelectorAll('button')).find(button => button.textContent === 'Remove 2').click());
        expect(onRemoveMany).toHaveBeenCalledWith(tiles);
        expect(bar()).toBeNull();
    });
});
