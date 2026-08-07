// @vitest-environment jsdom
import './gateway-ws-setup';
import { describe, expect, it } from 'vitest';
import { getWSModelOverride } from '../gateway/ws-chat';

describe('WebSocket model override', () => {
  it('preserves provider locks for router-side provider selection', () => {
    expect(getWSModelOverride('provider:openai')).toBe('provider:openai');
  });

  it('strips the provider prefix from concrete model IDs', () => {
    expect(getWSModelOverride('openai/gpt-4o')).toBe('gpt-4o');
  });
});
