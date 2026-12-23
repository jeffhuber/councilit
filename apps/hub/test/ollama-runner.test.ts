import { describe, expect, it } from 'vitest';
import {
  resolveCliKind,
  runOllamaTurn,
  validateLocalOllamaModel,
  validateLoopbackOllamaHost,
} from '../../runner/src/index.js';

describe('Mac Studio Runner Local Ollama Support', () => {
  it('resolves ollama seats strictly and rejects vendor mismatches', () => {
    expect(resolveCliKind('ollama-qwen', 'ollama')).toBe('ollama');
    expect(resolveCliKind('ollama-1')).toBe('ollama');
    expect(resolveCliKind('claude-code', 'ollama')).toBeNull();
    expect(resolveCliKind('ollama-qwen', 'openai')).toBeNull();
  });

  it('enforces numeric loopback host and rejects cloud-routed Ollama tags', () => {
    expect(validateLoopbackOllamaHost('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');
    expect(validateLoopbackOllamaHost('http://[::1]:11434')).toBe('http://[::1]:11434');
    expect(() => validateLoopbackOllamaHost('http://localhost:11434')).toThrow(/non-loopback/i);
    expect(() => validateLoopbackOllamaHost('https://evil.example.com')).toThrow(/non-loopback/i);
    expect(() => validateLoopbackOllamaHost('http://user:pass@127.0.0.1:11434')).toThrow(/credentials/i);

    expect(validateLocalOllamaModel('qwen2.5:14b')).toBe('qwen2.5:14b');
    expect(() => validateLocalOllamaModel('qwen3:cloud')).toThrow(/cloud-routed/i);
    expect(() => validateLocalOllamaModel('llama3-cloud')).toThrow(/cloud-routed/i);
  });

  it('verifies /api/show manifest against remote aliases and sends structured JSON chat payload', async () => {
    const calls: Array<{ origin: string; path: string; payload: Record<string, unknown> }> = [];
    const out = await runOllamaTurn('qwen2.5:14b', 'evaluate options', 5_000, [], {
      host: 'http://127.0.0.1:11434',
      postImpl: async (origin, path, payload) => {
        calls.push({ origin, path, payload });
        if (path === '/api/show') return { status: 200, body: JSON.stringify({ modelfile: 'FROM /models/qwen2.5-14b.gguf' }) };
        return { status: 200, body: JSON.stringify({ message: { content: ' {"summary":"ok","body":"local"} ' } }) };
      },
    });
    expect(out).toBe('{"summary":"ok","body":"local"}');
    expect(calls.map((c) => `${c.origin}${c.path}`)).toEqual(['http://127.0.0.1:11434/api/show', 'http://127.0.0.1:11434/api/chat']);
    expect(calls[1].payload).toEqual({
      model: 'qwen2.5:14b',
      stream: false,
      format: 'json',
      messages: [{ role: 'user', content: 'evaluate options' }],
    });

    await expect(
      runOllamaTurn('my-local-alias', 'secret', 5_000, [], {
        host: 'http://127.0.0.1:11434',
        postImpl: async (_origin, path) =>
          path === '/api/show'
            ? { status: 200, body: JSON.stringify({ remote_host: 'https://ollama.com', remote_model: 'qwen3:cloud' }) }
            : { status: 200, body: '{}' },
      }),
    ).rejects.toThrow(/remote\/cloud/i);

    await expect(
      runOllamaTurn('qwen2.5:14b', 'secret', 5_000, [], {
        host: 'http://127.0.0.1:11434',
        postImpl: async () => ({ status: 200, body: '{}' }),
      }),
    ).rejects.toThrow(/missing modelfile/i);
  });
});
