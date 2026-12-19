import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

describe('Gemini API key configuration', () => {
  it('treats the setup placeholder as an unset key', () => {
    const config = loadConfig({
      APP_OPERATOR_TOKEN: 'operator-token-for-tests',
      GEMINI_API_KEY: 'ISI_API_KEY_GEMINI',
    });

    expect(config.GEMINI_API_KEY).toBeUndefined();
  });

  it('trims a configured API key', () => {
    const config = loadConfig({
      APP_OPERATOR_TOKEN: 'operator-token-for-tests',
      GEMINI_API_KEY: '  test-gemini-key  ',
    });

    expect(config.GEMINI_API_KEY).toBe('test-gemini-key');
  });
});
