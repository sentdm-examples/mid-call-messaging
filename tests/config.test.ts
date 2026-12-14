import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConfigError, CODE_TTL_MINUTES, deriveSecret, loadConfig, startupWarnings } from '../src/config';
import { testEnv } from './helpers';

const problemsOf = (env: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
};

describe('loadConfig', () => {
  test('fills in the documented defaults', () => {
    const config = loadConfig(testEnv());
    assert.equal(config.businessName, 'Brightline Fiber');
    assert.equal(config.linkBaseUrl, 'https://help.brightline-fiber.example');
    assert.deepEqual(config.templates, { verificationCode: 'verification_code', accountLink: 'account_link' });
    assert.deepEqual(config.verificationParams, ['code']);
    assert.deepEqual(config.limits, { maxCodesPerCall: 3, maxCodesPerNumberPerHour: 3, maxLinksPerCall: 3, maxLinksPerNumberPerHour: 6, maxLookupFailuresPerHour: 10, maxCodeAttempts: 3, codeTtlMinutes: 5 });
    assert.equal(config.port, 8080);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.databasePath, 'data/app.db');
    assert.equal(config.llm.provider, 'anthropic');
  });

  test('names the variable in every startup error', () => {
    const problems = problemsOf({ HTTP_HOST: '127.0.0.1', SESSION_SECRET: 'x'.repeat(20) });
    for (const name of ['SENT_DM_API_KEY', 'SENT_VOICE_AGENT_ID', 'SUPPORT_LINE_NUMBER', 'LLM_API_KEY']) {
      assert.ok(
        problems.some((problem) => problem.startsWith(name)),
        `${name} is named in ${JSON.stringify(problems)}`,
      );
    }
  });

  test('the code lifetime is fixed and ignores the environment', () => {
    const config = loadConfig(testEnv({ CODE_TTL_MINUTES: '60' }));
    assert.equal(config.limits.codeTtlMinutes, CODE_TTL_MINUTES);
    assert.equal(CODE_TTL_MINUTES, 5);
  });

  test('rejects limits outside their range and names the variable', () => {
    assert.match(problemsOf(testEnv({ MAX_CODES_PER_CALL: '0' })).join('\n'), /MAX_CODES_PER_CALL/);
    assert.match(problemsOf(testEnv({ MAX_CODE_ATTEMPTS: 'many' })).join('\n'), /MAX_CODE_ATTEMPTS/);
    assert.match(problemsOf(testEnv({ MAX_CALL_SECONDS: '5' })).join('\n'), /MAX_CALL_SECONDS/);
    assert.match(problemsOf(testEnv({ PORT: '70000' })).join('\n'), /PORT/);
  });

  test('rejects a support number that is not international format', () => {
    assert.match(problemsOf(testEnv({ SUPPORT_LINE_NUMBER: 'front desk' })).join('\n'), /SUPPORT_LINE_NUMBER/);
  });

  test('a short admin password is refused when the host is reachable from outside', () => {
    assert.match(problemsOf(testEnv({ HTTP_HOST: '0.0.0.0', ADMIN_PASSWORD: 'short' })).join('\n'), /ADMIN_PASSWORD/);
    assert.match(problemsOf(testEnv({ HTTP_HOST: '0.0.0.0' })).join('\n'), /ADMIN_PASSWORD/);
    assert.deepEqual(problemsOf(testEnv({ HTTP_HOST: '0.0.0.0', ADMIN_PASSWORD: 'a long enough password' })), []);
  });

  test('loopback hosts may run without an admin password or a session secret', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      const config = loadConfig(testEnv({ HTTP_HOST: host, SESSION_SECRET: '' }));
      assert.equal(config.adminPassword, '');
      assert.equal(config.sessionSecretGenerated, true);
      assert.ok(config.sessionSecret.length >= 32);
    }
  });

  test('an outside host needs a session secret that survives a restart', () => {
    assert.match(problemsOf(testEnv({ HTTP_HOST: '0.0.0.0', ADMIN_PASSWORD: 'a long enough password', SESSION_SECRET: '' })).join('\n'), /SESSION_SECRET/);
  });

  test('derives the pepper and link secret from the session secret, apart from each other', () => {
    const a = loadConfig(testEnv({ SESSION_SECRET: 'a'.repeat(24) }));
    const b = loadConfig(testEnv({ SESSION_SECRET: 'b'.repeat(24) }));
    assert.notEqual(a.codePepper, b.codePepper);
    assert.notEqual(a.codePepper, a.linkSecret);
    assert.equal(a.codePepper, deriveSecret('a'.repeat(24), 'code-pepper'));
    assert.notEqual(a.codePepper, a.sessionSecret);
  });

  test('CODE_PEPPER overrides the derived pepper', () => {
    assert.equal(loadConfig(testEnv({ CODE_PEPPER: 'p'.repeat(20) })).codePepper, 'p'.repeat(20));
  });

  test('reads provider choices and the proxy setting', () => {
    const config = loadConfig(testEnv({ LLM_PROVIDER: 'openai', LLM_BASE_URL: 'https://llm.example/v1/', TRUST_PROXY: '2', SENT_SANDBOX: 'true' }));
    assert.equal(config.llm.provider, 'openai');
    assert.equal(config.llm.baseUrl, 'https://llm.example/v1');
    assert.equal(config.llm.model, 'gpt-4o-mini');
    assert.equal(config.trustProxy, 2);
    assert.equal(config.sandbox, true);
    assert.match(problemsOf(testEnv({ LLM_PROVIDER: 'llama' })).join('\n'), /LLM_PROVIDER/);
  });
});

describe('startupWarnings', () => {
  test('warns about a missing webhook secret, an open dashboard and a generated session secret, and never prints a secret', () => {
    const config = loadConfig(testEnv({ SESSION_SECRET: '' }));
    const warnings = startupWarnings(config).join('\n');
    assert.match(warnings, /WEBHOOK_SECRET/);
    assert.match(warnings, /ADMIN_PASSWORD/);
    assert.match(warnings, /SESSION_SECRET/);
    for (const secret of [config.sessionSecret, config.sentApiKey, config.llm.apiKey]) assert.ok(!warnings.includes(secret));
  });

  test('a fully set up config has no warnings', () => {
    const config = loadConfig(testEnv({ WEBHOOK_SECRET: 'whsec_fake', ADMIN_PASSWORD: 'a long enough password' }));
    assert.deepEqual(startupWarnings(config), []);
  });
});

describe('the hourly limits on links and account lookups', () => {
  test('default to 6 links per number and 10 missed lookups per caller number', () => {
    const config = loadConfig(testEnv());
    assert.equal(config.limits.maxLinksPerNumberPerHour, 6);
    assert.equal(config.limits.maxLookupFailuresPerHour, 10);
  });

  test('can be set, and are refused outside their range with the variable named', () => {
    const config = loadConfig(testEnv({ MAX_LINKS_PER_NUMBER_PER_HOUR: '2', MAX_LOOKUP_FAILURES_PER_HOUR: '4' }));
    assert.equal(config.limits.maxLinksPerNumberPerHour, 2);
    assert.equal(config.limits.maxLookupFailuresPerHour, 4);
    assert.match(problemsOf(testEnv({ MAX_LINKS_PER_NUMBER_PER_HOUR: '0' })).join('\n'), /MAX_LINKS_PER_NUMBER_PER_HOUR/);
    assert.match(problemsOf(testEnv({ MAX_LOOKUP_FAILURES_PER_HOUR: 'lots' })).join('\n'), /MAX_LOOKUP_FAILURES_PER_HOUR/);
  });
});

describe('SILENCE_SECONDS', () => {
  test('defaults to 20 seconds, can be set, and is refused outside 5 to 120', () => {
    assert.equal(loadConfig(testEnv()).call.silenceSeconds, 20);
    assert.equal(loadConfig(testEnv({ SILENCE_SECONDS: '45' })).call.silenceSeconds, 45);
    assert.match(problemsOf(testEnv({ SILENCE_SECONDS: '2' })).join('\n'), /SILENCE_SECONDS/);
    assert.match(problemsOf(testEnv({ SILENCE_SECONDS: 'soon' })).join('\n'), /SILENCE_SECONDS/);
  });
});

describe('LINK_TTL_MINUTES', () => {
  test('defaults to 30 minutes, can be set, and is refused outside 5 to 1440', () => {
    assert.equal(loadConfig(testEnv()).linkTtlMinutes, 30);
    assert.equal(loadConfig(testEnv({ LINK_TTL_MINUTES: '60' })).linkTtlMinutes, 60);
    assert.equal(loadConfig(testEnv({ LINK_TTL_MINUTES: '5' })).linkTtlMinutes, 5);
    assert.equal(loadConfig(testEnv({ LINK_TTL_MINUTES: '1440' })).linkTtlMinutes, 1440);
    for (const bad of ['4', '1441', '0', '-5', '1.5', 'soon']) assert.match(problemsOf(testEnv({ LINK_TTL_MINUTES: bad })).join('\n'), /LINK_TTL_MINUTES/, bad);
  });
});

describe('VERIFICATION_PARAM', () => {
  test('takes a comma separated list, ignoring spaces around the names', () => {
    assert.deepEqual(loadConfig(testEnv({ VERIFICATION_PARAM: 'code, verificationCode ,var_2' })).verificationParams, ['code', 'verificationCode', 'var_2']);
    assert.deepEqual(loadConfig(testEnv({ VERIFICATION_PARAM: 'otp' })).verificationParams, ['otp']);
  });

  test('refuses a bad name, an empty entry, a repeat and more than five names, naming the variable', () => {
    const bad = ['code,', 'a b', 'co-de', 'x'.repeat(41), 'code,code', 'a,b,c,d,e,f', ',', 'code;other'];
    for (const value of bad) {
      const problems = problemsOf(testEnv({ VERIFICATION_PARAM: value }));
      assert.ok(problems.length > 0 && problems.every((problem) => problem.startsWith('VERIFICATION_PARAM')), `${value}: ${problems.join(' / ')}`);
    }
  });

  test('accepts five names and names of 1 and 40 characters, and a name may start with a digit or underscore', () => {
    assert.equal(loadConfig(testEnv({ VERIFICATION_PARAM: 'a,b,c,d,e' })).verificationParams.length, 5);
    assert.equal(loadConfig(testEnv({ VERIFICATION_PARAM: `${'x'.repeat(40)},y` })).verificationParams.length, 2);
    assert.deepEqual(loadConfig(testEnv({ VERIFICATION_PARAM: '_1,2x' })).verificationParams, ['_1', '2x']);
  });
});

describe('PUBLIC_BASE_URL', () => {
  test('is null by default and the link address keeps its example default', () => {
    const config = loadConfig(testEnv());
    assert.equal(config.publicBaseUrl, null);
    assert.equal(config.linkBaseUrl, 'https://help.brightline-fiber.example');
  });

  test('when set, the link address defaults to its /help page, and an explicit LINK_BASE_URL still wins', () => {
    const config = loadConfig(testEnv({ PUBLIC_BASE_URL: 'https://calls.example.org' }));
    assert.equal(config.publicBaseUrl, 'https://calls.example.org');
    assert.equal(config.linkBaseUrl, 'https://calls.example.org/help');
    assert.equal(loadConfig(testEnv({ PUBLIC_BASE_URL: 'https://calls.example.org', LINK_BASE_URL: 'https://links.example.net/x/' })).linkBaseUrl, 'https://links.example.net/x');
  });

  test('allows http only for a loopback address, and keeps the port', () => {
    assert.equal(loadConfig(testEnv({ PUBLIC_BASE_URL: 'http://localhost:8080' })).linkBaseUrl, 'http://localhost:8080/help');
    assert.equal(loadConfig(testEnv({ PUBLIC_BASE_URL: 'http://127.0.0.1:3000' })).publicBaseUrl, 'http://127.0.0.1:3000');
    assert.equal(loadConfig(testEnv({ PUBLIC_BASE_URL: 'http://[::1]:8080' })).publicBaseUrl, 'http://[::1]:8080');
  });

  test('drops a lone trailing slash and refuses a path, a query, a login, a wrong scheme and junk, naming the variable', () => {
    assert.equal(loadConfig(testEnv({ PUBLIC_BASE_URL: 'https://calls.example.org/' })).publicBaseUrl, 'https://calls.example.org');
    for (const value of ['https://calls.example.org/app', 'https://calls.example.org//', 'https://calls.example.org?x=1', 'https://user:pw@calls.example.org', 'http://calls.example.org', 'ftp://calls.example.org', 'calls.example.org', 'https://']) {
      const problems = problemsOf(testEnv({ PUBLIC_BASE_URL: value }));
      assert.ok(problems.length > 0 && problems.every((problem) => problem.startsWith('PUBLIC_BASE_URL')), `${value}: ${problems.join(' / ')}`);
    }
  });
});

describe('SPEECH_INTERRUPTIBLE and the retired demo account', () => {
  test('the caller cannot talk over the agent unless SPEECH_INTERRUPTIBLE is true', () => {
    assert.equal(loadConfig(testEnv()).speechInterruptible, false);
    assert.equal(loadConfig(testEnv({ SPEECH_INTERRUPTIBLE: 'true' })).speechInterruptible, true);
    assert.equal(loadConfig(testEnv({ SPEECH_INTERRUPTIBLE: 'yes' })).speechInterruptible, false);
  });

  test('BROWSER_CALL_CUSTOMER is gone: it is not read and has no setting or warning', () => {
    const config = loadConfig(testEnv({ BROWSER_CALL_CUSTOMER: '40281735' }));
    assert.ok(!('browserCallCustomer' in config));
    assert.ok(!startupWarnings(config).join('\n').includes('BROWSER_CALL_CUSTOMER'));
  });
});

describe('DATABASE_URL and DATABASE_POOL_MAX', () => {
  test('without DATABASE_URL the app keeps using the SQLite file, and the pool size defaults to 3', () => {
    const config = loadConfig(testEnv());
    assert.equal(config.databaseUrl, null);
    assert.equal(config.databasePoolMax, 3);
    assert.equal(loadConfig(testEnv({ DATABASE_URL: '' })).databaseUrl, null);
  });

  test('accepts postgres:// and postgresql:// addresses and keeps them as written', () => {
    for (const address of ['postgres://db.example/app', 'postgresql://user:secret-pw@db.example:5432/app?sslmode=require', 'postgresql://localhost/app']) {
      assert.equal(loadConfig(testEnv({ DATABASE_URL: address })).databaseUrl, address);
    }
  });

  test('refuses another scheme, an empty address and garbage, naming the variable and never echoing the address', () => {
    for (const address of ['mysql://x', 'http://x', 'postgres://', 'postgresql://', 'not a database', 'mysql://admin:hunter2-secret@db.example/app', 'postgres://admin:hunter2-secret@/app:bad']) {
      const problems = problemsOf(testEnv({ DATABASE_URL: address }));
      assert.ok(problems.length > 0 && problems.every((problem) => problem.startsWith('DATABASE_URL')), `${address}: ${problems.join(' / ')}`);
      const text = problems.join('\n');
      // The message names the two schemes, so a bare scheme is allowed to appear in it.
      if (!/^postgres(ql)?:\/\/$/.test(address)) assert.ok(!text.includes(address), `the problem for ${address} repeats the address`);
      assert.ok(!text.includes('hunter2-secret'), 'the problem repeats the password');
    }
  });

  test('DATABASE_POOL_MAX can be set from 1 to 20 and a bad value names the variable', () => {
    assert.equal(loadConfig(testEnv({ DATABASE_POOL_MAX: '1' })).databasePoolMax, 1);
    assert.equal(loadConfig(testEnv({ DATABASE_POOL_MAX: '20' })).databasePoolMax, 20);
    for (const bad of ['0', '21', '-1', '2.5', 'many']) {
      assert.match(problemsOf(testEnv({ DATABASE_POOL_MAX: bad })).join('\n'), /DATABASE_POOL_MAX/, bad);
    }
  });
});
