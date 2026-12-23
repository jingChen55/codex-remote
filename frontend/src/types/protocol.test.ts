import { describe, expect, it } from 'vitest';
import {
  mergeMessages,
  parseApproval,
  parseEnvelope,
  parseMessage,
  parseSession,
  upsertSessionList,
} from './protocol';

describe('protocol runtime contract parsers', () => {
  it('rejects malformed payloads and parses valid objects', () => {
    expect(parseSession(null)).toBeNull();
    expect(parseSession({ id: '' })).toBeNull();

    const sess = parseSession({ id: 'codex_1', title: 'Fix login', updatedAt: 100 });
    expect(sess?.id).toBe('codex_1');
    expect(sess?.agent).toBe('codex');
    expect(sess?.contextRemaining).toBe(1);

    expect(parseMessage({ id: 'm1' })).toBeNull();
    const msg = parseMessage({ id: 'm1', sessionId: 'codex_1', content: 'hi', seq: 2 });
    expect(msg?.seq).toBe(2);

    expect(parseApproval({ id: 'a1' })).toBeNull();
    const ap = parseApproval({ id: 'a1', sessionId: 'codex_1', state: 'pending', risk: 'high' });
    expect(ap?.risk).toBe('high');

    expect(parseEnvelope({ type: 'event' })).toBeNull();
    const env = parseEnvelope({ v: 1, type: 'event', seq: 5, payload: { kind: 'message.created' } });
    expect(env?.seq).toBe(5);
  });

  it('deduplicates messages on reconnect catch-up and sorts by seq', () => {
    const existing = [
      { id: 'm2', sessionId: 's1', seq: 2, role: 'user', kind: 'text', content: 'second', createdAt: 20 },
    ];
    const incoming = [
      { id: 'm1', sessionId: 's1', seq: 1, role: 'user', kind: 'text', content: 'first', createdAt: 10 },
      { id: 'm2', sessionId: 's1', seq: 2, role: 'user', kind: 'text', content: 'second-updated', createdAt: 20 },
    ];
    const merged = mergeMessages(existing, incoming);
    expect(merged.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(merged[1].content).toBe('second-updated');
  });

  it('keeps deterministic session order on equal timestamps', () => {
    let list = upsertSessionList([], {
      id: 'b',
      hostId: 'h',
      agent: 'codex',
      project: 'p',
      cwd: '',
      title: 'B',
      branch: 'main',
      state: 'idle',
      model: '',
      contextRemaining: 1,
      lastSeq: 1,
      updatedAt: 500,
    });
    list = upsertSessionList(list, {
      id: 'a',
      hostId: 'h',
      agent: 'codex',
      project: 'p',
      cwd: '',
      title: 'A',
      branch: 'main',
      state: 'idle',
      model: '',
      contextRemaining: 1,
      lastSeq: 2,
      updatedAt: 500,
    });
    expect(list.map((s) => s.id)).toEqual(['a', 'b']);
  });
});
