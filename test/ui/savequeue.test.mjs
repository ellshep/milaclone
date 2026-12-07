import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { adoptTaskMetadata, createSaveQueue } from '../../public/js/savequeue.js';
import tasklist from '../../tasklist.js';

// The save protocol through its interface, against an in-memory server.

function setup({ replies = [] } = {}) {
  const sent = [];
  const local = { a: { title: 'Local', tasks: [] } };
  const saved = [];
  const server = {
    // each call takes the next scripted reply, else echoes a successful save
    send: vi.fn(async (id, body, keepalive) => {
      sent.push({ id, body: JSON.parse(JSON.stringify(body)), keepalive });
      const r = replies.length ? replies.shift() : 'ok';
      if (r !== 'ok') return r;
      return { id, data: { ...local[id], ...body.data } };
    }),
  };
  const q = createSaveQueue({
    send: server.send,
    delay: 400,
    current: (id, key) => local[id]?.[key],
    onSaved: (id, item, patch) => saved.push({ id, item, patch }),
  });
  return { q, sent, local, saved, server };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('adopts only server status metadata in place if the displayed tasks agree', () => {
  const task = { id: 'a', text: 'Milk', status: 'done', statusReason: 'set aside' };
  const tasks = [task];
  const saved = { text: 'Milk', id: 'a', status: 'done', statusAt: 1000 };
  expect(adoptTaskMetadata(tasks, [saved])).toBe(true);
  expect(tasks[0]).toBe(task);
  expect(task).toEqual(saved);
  expect(adoptTaskMetadata(tasks, [{ ...saved, text: 'Eggs', statusAt: 2000 }])).toBe(false);
  expect(adoptTaskMetadata(tasks, [])).toBe(false);
  expect(task).toEqual(saved);
});

it('#124 adopts move metadata in place even when a cached task has the old fields', () => {
  const milk = { id: 'milk', text: 'Buy milk', status: 'done' };
  const parcel = { id: 'parcel', text: 'Post the parcel', status: 'open' };
  const move = {
    from: 'i_inbox',
    at: Date.parse('2026-11-20T09:30:00Z'),
    by: 'api',
    reason: 'Post office closes early',
  };
  const saved = [
    { ...milk, moved: null },
    { ...parcel, moved: move },
  ];
  Object.assign(parcel, { movedFrom: move.from, movedAt: move.at, movedBy: move.by, moveReason: move.reason });
  const tasks = [milk, parcel];
  expect(adoptTaskMetadata(tasks, saved)).toBe(true);
  expect(tasks[0]).toBe(milk);
  expect(tasks[1]).toBe(parcel);
  expect(tasks).toEqual(saved);
});

describe('save queue', () => {
  it('sends every field edited inside the debounce window as one save', async () => {
    const { q, sent } = setup();
    q.edit('a', { title: 'One' });
    await vi.advanceTimersByTimeAsync(300);
    q.edit('a', { caption: 'Two' }); // restarts the window
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ id: 'a', body: { data: { title: 'One', caption: 'Two' } }, keepalive: false }]);
  });

  it('sends the tracked base with a task edit and adopts the server list as the new base', async () => {
    const { q, sent, saved } = setup();
    q.track('a', [{ id: 't1', text: 'Milk' }]);
    q.edit('a', { tasks: [{ id: 't1', text: 'Oat milk' }] });
    await q.flush('a');
    expect(sent[0].body.baseTasks).toEqual([{ id: 't1', text: 'Milk' }]);
    expect(saved[0].patch).toEqual({ tasks: [{ id: 't1', text: 'Oat milk' }] });

    q.edit('a', { tasks: [{ id: 't1', text: 'Soy milk' }] });
    await q.flush('a');
    expect(sent[1].body.baseTasks).toEqual([{ id: 't1', text: 'Oat milk' }]);
  });

  it('#124 leaves move history out of both task arrays on save without changing local tasks', async () => {
    const { q, sent } = setup();
    const parcel = { id: 'parcel', text: 'Post the parcel', status: 'open' };
    const moved = { from: 'i_inbox', at: Date.parse('2026-11-20T09:30:00Z'), by: 'api', reason: null };
    const edited = { ...parcel, status: 'done', moved };
    q.track('a', [{ ...parcel, moved }]);
    q.edit('a', { tasks: [edited] });
    await q.flush('a', { keepalive: true });
    expect(sent).toEqual([
      { id: 'a', body: { data: { tasks: [{ ...parcel, status: 'done' }] }, baseTasks: [parcel] }, keepalive: true },
    ]);
    expect(edited.moved).toEqual(moved);
  });

  it('a non-task edit carries no base', async () => {
    const { q, sent } = setup();
    q.track('a', [{ id: 't1' }]);
    q.edit('a', { title: 'x' });
    await q.flush('a');
    expect(sent[0].body).toEqual({ data: { title: 'x' } });
  });

  it.each(['queued', 'in flight'])('keeps task metadata when a list rename is %s', async renameState => {
    const tasks = [{ id: 't1', text: 'Milk', status: 'done' }];
    const savedTasks = [{ ...tasks[0], statusAt: 1000 }];
    let acknowledgeTasks, acknowledgeTitle;
    const send = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise(resolve => (acknowledgeTasks = () => resolve({ data: { tasks: savedTasks } })))
      )
      .mockImplementationOnce(
        () => new Promise(resolve => (acknowledgeTitle = () => resolve({ data: { title: 'Renamed' } })))
      )
      .mockResolvedValue(false);
    const q = createSaveQueue({
      send,
      delay: 400,
      current: () => tasks,
      onSaved: (_id, saved, patch) => patch.tasks && adoptTaskMetadata(tasks, saved.data.tasks),
    });
    q.track('a', [{ ...tasks[0], status: 'open' }]);
    q.edit('a', { tasks });
    const taskSave = q.flush('a');
    q.edit('a', { title: 'Renamed' });
    const titleSave = renameState === 'in flight' ? q.flush('a') : null;
    expect(q.pending('a')).toBe(true);

    acknowledgeTasks();
    await taskSave;
    expect(tasks).toEqual(savedTasks);
    const rename = titleSave || q.flush('a');
    acknowledgeTitle();
    await rename;
    q.edit('a', { tasks: [{ ...tasks[0], text: 'Oat milk' }] });
    await q.flush('a');
    expect(send.mock.lastCall[1].baseTasks).toEqual(savedTasks);
  });

  it('retries a failed save with the current values, backing off', async () => {
    const { q, sent, local, saved } = setup({ replies: [null, null] });
    local.a.title = 'Typed'; // surfaces update their copy, then queue the edit
    q.edit('a', { title: 'Typed' });
    await q.flush('a');
    expect(q.pending('a')).toBe(true);
    expect(saved).toHaveLength(0);

    local.a.title = 'Typed more'; // the user kept going after the failure
    await vi.advanceTimersByTimeAsync(2000); // first retry after 2 s
    expect(sent[1].body.data.title).toBe('Typed more');

    await vi.advanceTimersByTimeAsync(3999); // second retry waits 4 s
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(3);
    expect(saved).toHaveLength(1);
    expect(q.pending()).toBe(false);
  });

  it('a retry never overwrites a newer edit queued meanwhile', async () => {
    const { q, sent, server, local } = setup();
    let fail;
    server.send.mockImplementationOnce(async (id, body) => {
      sent.push({ id, body });
      return new Promise(r => (fail = r));
    });
    Object.assign(local.a, { title: 'Old', caption: 'Cap' });
    q.edit('a', { title: 'Old', caption: 'Cap' });
    const inFlight = q.flush('a');
    local.a.title = 'Newer';
    q.edit('a', { title: 'Newer' }); // edited while the first save is in flight
    fail(null);
    await inFlight;
    await q.flush('a');
    expect(sent[1].body.data).toEqual({ title: 'Newer', caption: 'Cap' });
  });

  // Issue #161: Quick notes drops a list from its copy as it deletes it, so a
  // save still waiting to retry can no longer read the list there.
  it('a retry after the surface dropped the item sends the failed task edit with its base', async () => {
    const { q, sent, local } = setup({ replies: [null] });
    q.track('a', [{ id: 't1', text: 'Milk', status: 'open' }]);
    local.a.tasks = [
      { id: 't1', text: 'Milk', status: 'open' },
      { id: 't2', text: 'Bread', status: 'open' },
    ];
    q.edit('a', { tasks: local.a.tasks });
    await q.flush('a');
    delete local.a;
    await q.flush('a');
    expect(sent[1].body).toEqual({
      data: {
        tasks: [
          { id: 't1', text: 'Milk', status: 'open' },
          { id: 't2', text: 'Bread', status: 'open' },
        ],
      },
      baseTasks: [{ id: 't1', text: 'Milk', status: 'open' }],
    });
  });

  it('does not retry a rejected save', async () => {
    const { q, sent, saved } = setup({ replies: [false] });
    q.edit('a', { title: 'x' });
    await q.flush('a');
    await vi.advanceTimersByTimeAsync(120000);
    expect(sent).toHaveLength(1);
    expect(saved).toHaveLength(0);
    expect(q.pending('a')).toBe(false);
  });

  it('flush with no id sends every queued item and passes keepalive', async () => {
    const { q, sent } = setup();
    q.edit('a', { title: 'x' });
    q.edit('b', { title: 'y' });
    expect(q.pending()).toBe(true);
    await q.flush(undefined, { keepalive: true });
    expect(sent.map(s => [s.id, s.keepalive])).toEqual([
      ['a', true],
      ['b', true],
    ]);
    await q.flush('a'); // nothing left: no request
    expect(sent).toHaveLength(2);
  });

  it('take hands back a failed field with its current value', async () => {
    const { q, local } = setup({ replies: [null] });
    local.a.text = 'first';
    q.edit('a', { text: 'first' });
    await q.flush('a');
    local.a.text = 'second';
    expect(q.take('a')).toEqual({ text: 'second' });
  });

  it('take removes queued fields so the caller can send them itself', async () => {
    const { q, sent } = setup();
    q.edit('a', { text: 'hello' });
    expect(q.take('a')).toEqual({ text: 'hello' });
    expect(q.pending('a')).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(0);
  });

  it('stops retrying after six tries and keeps the edit for the next flush', async () => {
    const { q, sent, server } = setup();
    server.send.mockImplementation(async (id, body) => {
      sent.push({ id, body });
      return null;
    });
    q.edit('a', { title: 'x' });
    await q.flush('a');
    await vi.advanceTimersByTimeAsync(20 * 60000);
    expect(sent).toHaveLength(7); // the first save plus six retries
    expect(q.pending('a')).toBe(true);

    server.send.mockImplementation(async (id, body) => {
      sent.push({ id, body });
      return { id, data: body.data };
    });
    await q.flush(); // e.g. the browser is back online
    expect(sent).toHaveLength(8);
    expect(q.pending()).toBe(false);
  });

  it('a newer edit queued while a save fails goes out on its own debounce', async () => {
    const { q, sent, server, local } = setup();
    let fail;
    server.send.mockImplementationOnce(async (id, body) => {
      sent.push({ id, body });
      return new Promise(r => (fail = r));
    });
    q.edit('a', { title: 'Old' });
    const inFlight = q.flush('a');
    local.a.caption = 'New';
    q.edit('a', { caption: 'New' });
    fail(null);
    await inFlight;
    await vi.advanceTimersByTimeAsync(400); // the debounce, not the 2 s retry
    expect(sent).toHaveLength(2);
    expect(sent[1].body.data.caption).toBe('New');
  });

  it('counts a save in flight as pending', async () => {
    const { q, server } = setup();
    let land;
    server.send.mockImplementationOnce(async (id, body) => new Promise(r => (land = () => r({ id, data: body.data }))));
    q.edit('a', { title: 'x' });
    const inFlight = q.flush('a');
    expect(q.pending('a')).toBe(true);
    expect(q.pending()).toBe(true);
    land();
    await inFlight;
    expect(q.pending()).toBe(false);
  });

  // Issue #166: deleting a card or closing Quick notes flushes first, and must
  // not act until a save the debounce already sent has landed.
  it.each([
    ['the item', 'a'],
    ['every item', undefined],
  ])('a flush of %s waits for a save already in flight', async (_, id) => {
    const { q, sent, server } = setup();
    let land;
    server.send.mockImplementationOnce(async (sid, body) => {
      sent.push({ id: sid, body });
      return new Promise(r => (land = () => r({ id: sid, data: body.data })));
    });
    q.edit('a', { title: 'Typed' });
    await vi.advanceTimersByTimeAsync(400); // the debounce sends it
    expect(sent).toHaveLength(1);

    let flushed = false;
    const flush = q.flush(id).then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(false);
    expect(sent).toHaveLength(1); // nothing new to send

    land();
    await flush;
    expect(q.pending()).toBe(false);
  });

  // Issue #165: Quick notes deletes a list only once its saves have landed.
  it('landed is false while a failed save waits to retry, true once it lands', async () => {
    const { q, sent, local } = setup({ replies: [null] });
    local.a.title = 'x';
    q.edit('a', { title: 'x' });
    expect(await q.landed('a')).toBe(false);
    expect(await q.landed('a')).toBe(true);
    expect(sent.map(s => s.body.data)).toEqual([{ title: 'x' }, { title: 'x' }]);
  });

  it('a save without tasks leaves the task base alone', async () => {
    const { q, sent, server } = setup();
    q.track('a', [{ id: 't1', text: 'Milk' }]);
    // the server's list has a task this surface hasn't shown yet
    server.send.mockImplementationOnce(async (id, body) => {
      sent.push({ id, body });
      return {
        id,
        data: {
          title: body.data.title,
          tasks: [
            { id: 't1', text: 'Milk' },
            { id: 't2', text: 'Eggs' },
          ],
        },
      };
    });
    q.edit('a', { title: 'Shopping' });
    await q.flush('a');
    q.edit('a', { tasks: [{ id: 't1', text: 'Milk', status: 'done' }] });
    await q.flush('a');
    expect(sent[1].body.baseTasks).toEqual([{ id: 't1', text: 'Milk' }]); // so Eggs isn't read as deleted
  });

  // Save 1 lands on a server that merges like canvas-routes.js (tasklist.merge), but its
  // reply is held; meanwhile `elsewhere` changes the stored list and the user
  // queues save 2 (a list, or a function that edits save 1's list in place, as
  // cards.js does), so the surface keeps its copy. Returns the stored list after save 2.
  async function whileInFlight(start, save1, elsewhere, save2) {
    let stored = start;
    let land;
    const send = vi.fn(async (id, body) => {
      stored = tasklist.merge(body.baseTasks, stored, body.data.tasks);
      if (!land) await new Promise(r => (land = r)); // hold the first reply
      return { id, data: { tasks: stored } };
    });
    const q = createSaveQueue({ send, delay: 400, current: () => undefined });
    q.track('a', start);
    q.edit('a', { tasks: save1 });
    const first = q.flush('a');
    await vi.waitFor(() => expect(land).toBeTypeOf('function'));
    stored = elsewhere(stored);
    q.edit('a', { tasks: typeof save2 === 'function' ? save2(save1) : save2 });
    land();
    await first;
    await q.flush('a');
    return stored;
  }

  it('a task added elsewhere while edits are queued survives the next save', async () => {
    const out = await whileInFlight(
      [{ id: 't1', text: 'M' }],
      [{ id: 't1', text: 'Mi' }],
      s => [...s, { id: 'v1', text: 'Call mum' }], // POST /api/tasks from voice
      [{ id: 't1', text: 'Mil' }]
    );
    expect(out).toEqual([
      { id: 't1', text: 'Mil' },
      { id: 'v1', text: 'Call mum' },
    ]);
  });

  it('the next save does not undo an edit made elsewhere after the first one landed', async () => {
    const out = await whileInFlight(
      [
        { id: 'f', text: 'Floss', status: 'open' },
        { id: 's', text: 'Stretch' },
      ],
      [
        { id: 'f', text: 'Floss', status: 'done' },
        { id: 's', text: 'Stretch' },
      ],
      s => s.map(t => (t.id === 'f' ? { ...t, status: 'open' } : t)), // the laptop unticks Floss
      tasks => {
        tasks[1].text = 'Stretch more'; // the same list, edited in place
        return tasks;
      }
    );
    expect(out).toEqual([
      { id: 'f', text: 'Floss', status: 'open' },
      { id: 's', text: 'Stretch more' },
    ]);
  });

  it('a task added by the first save and moved away meanwhile is not brought back', async () => {
    const out = await whileInFlight(
      [{ id: 't1', text: 'Milk' }],
      [
        { id: 't1', text: 'Milk' },
        { id: 'n', text: 'Bread' },
      ],
      s => s.filter(t => t.id !== 'n'), // PATCH /api/tasks/n { listId } moves it to another list
      [
        { id: 't1', text: 'Oat milk' },
        { id: 'n', text: 'Bread' },
      ]
    );
    expect(out).toEqual([{ id: 't1', text: 'Oat milk' }]);
  });
});
