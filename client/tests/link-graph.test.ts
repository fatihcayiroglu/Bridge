// The link map of pages or notes (D10-12-08): every node is a button that opens it with a click, Enter or Space and
// nothing else, the links are written out below the picture, and a link to a page not written yet says so.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import LinkGraph from '../js/core/workspace/LinkGraph.svelte';

afterEach(() => cleanup());

const NODES = [
  { id: 'a', title: 'A very long title of a page indeed', tags: [] },
  { id: 'b', title: 'Plans', tags: [] },
  { id: 'c', title: 'Alone', tags: [] },
  { id: 'd', title: 'Also alone', tags: [] },
];

describe('the link map', () => {
  it('says there is nothing yet when nothing links', () => {
    render(LinkGraph, { nodes: [], edges: [], onOpen: vi.fn() });
    expect(document.querySelector('.lg-muted')).not.toBeNull();
    expect(document.querySelector('svg')).toBeNull();
  });

  it('opens a node on a click, Enter or Space, writes the links out, and names a page not written yet', async () => {
    const onOpen = vi.fn();
    render(LinkGraph, { nodes: NODES, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }], missing: [{ from: 'b', title: 'Later' }], onOpen });
    const a = screen.getByRole('button', { name: NODES[0]!.title });
    await fireEvent.click(a);
    await fireEvent.keyDown(a, { key: 'Enter' });
    await fireEvent.keyDown(a, { key: ' ' });
    await fireEvent.keyDown(a, { key: 'x' });
    expect(onOpen.mock.calls).toEqual([['a'], ['a'], ['a']]);
    expect(document.querySelectorAll('.lg-edge')).toHaveLength(2);
    expect(document.querySelector('.lg-missing')?.textContent).toContain('Plans → Later');
    expect(document.body.textContent).toContain('A very long title…');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toContain('Plans → A very long title of a page indeed');
  });
});
