import { describe, expect, it } from 'vitest';
import { parsePairingQR } from './PairingModal';

describe('parsePairingQR', () => {
  it('parses codexremote://, http://, file://, JSON, and plain 6-char codes', () => {
    expect(
      parsePairingQR('codexremote://pair?code=5Y8-V75&host=http%3A%2F%2F192.168.13.76%3A7681'),
    ).toEqual({ code: '5Y8-V75', host: 'http://192.168.13.76:7681' });

    expect(parsePairingQR('http://192.168.13.76:5173/?pair=A7K-9M2')).toEqual({
      code: 'A7K-9M2',
      host: 'http://192.168.13.76:5173',
    });

    expect(parsePairingQR('file:///Applications/Codex%20Remote.app/dist/index.html/?pair=K7X-92M')).toEqual({
      code: 'K7X-92M',
      host: undefined,
    });

    expect(parsePairingQR('{"code":"ABC-123","host":"http://100.64.1.2:7681"}')).toEqual({
      code: 'ABC-123',
      host: 'http://100.64.1.2:7681',
    });

    expect(parsePairingQR('k7x92m')).toEqual({ code: 'K7X-92M' });
  });
});
