import { describe, expect, test } from 'bun:test';

import {
  datamask,
  maskDomain,
  maskEmail,
  maskString,
  splitCharacters,
} from './datamask';

test('null optional settings use defaults without overriding an explicit zero', () => {
  for (const mask of [maskString, maskDomain]) {
    const input = 'hunter2secret.example.com';
    expect(mask(input, null)).toBe(mask(input));
    expect(mask(input, '#', null)).toBe(mask(input, '#'));
    expect(mask(input, null, null)).toBe(mask(input));
    expect(mask(input, null, 0)).toBe(input);
  }
  const input = 'hunter2secret@example.com';
  expect(maskEmail(input, null)).toBe(maskEmail(input));
  expect(maskEmail(input, '#', null)).toBe(maskEmail(input, '#'));
  expect(maskEmail(input, '#', 20, null)).toBe(maskEmail(input, '#', 20));
  expect(maskEmail(input, null, null, null)).toBe(maskEmail(input));
  expect(maskEmail('hunter2secret', null, null)).toBe(
    maskString('hunter2secret', '*', 50),
  );
  expect(maskEmail(input, null, 0, 0)).toBe(input);
});

test.each(['', 'secret', 'secret@example.com'])(
  'rejects NaN percentages before masking %j',
  (value) => {
    expect(() => maskString(value, '*', NaN)).toThrow(RangeError);
    expect(() => maskDomain(value, '*', NaN)).toThrow(RangeError);
    expect(() => maskEmail(value, '*', NaN)).toThrow(RangeError);
    expect(() => maskEmail(value, '*', 50, NaN)).toThrow(RangeError);
  },
);

test('a broken Intl.Segmenter is probed only once', async () => {
  // A fresh process gives the module a fresh lazy cache without exposing a test-only
  // reset hook in the public API.
  const moduleURL = new URL('./datamask.ts', import.meta.url).href;
  const script = `
    let attempts = 0;
    Object.defineProperty(Intl, 'Segmenter', {
      configurable: true,
      value: class BrokenSegmenter {
        constructor() {
          attempts++;
          throw new Error('unavailable');
        }
      },
    });
    const { splitCharacters } = await import(${JSON.stringify(moduleURL)});
    splitCharacters('first');
    splitCharacters('second');
    process.stdout.write(String(attempts));
  `;
  const child = Bun.spawn([process.execPath, '-e', script], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  expect(stderr).toBe('');
  expect(exitCode).toBe(0);
  expect(stdout).toBe('1');
});

// The outputs the `datamask` npm package produced for the same calls, so a caller moving
// off it sees nothing change for a value with no astral characters.
describe('maskString', () => {
  test('matches the datamask package on its own README example', () => {
    expect(maskString("I'm a string!", '*', 30)).toBe("I'm a***ring!");
  });

  test('defaults to * and 60 percent', () => {
    expect(maskString('hunter2secret')).toBe('hun*******ret');
    expect(maskString('hunter2secret', '#')).toBe('hun#######ret');
  });

  test('hides the proportion asked for and splits the remainder shorter half first', () => {
    expect(maskString('abcdefghij', '*', 50)).toBe('ab*****hij');
    expect(maskString('abcdefghij', '*', 0)).toBe('abcdefghij');
    expect(maskString('abcdefghij', '*', 100)).toBe('**********');
  });

  test('returns an empty string for an empty value', () => {
    expect(maskString('')).toBe('');
  });

  test('rounds the hidden count down and puts the shorter visible half in front', () => {
    // One character at 60%: floor(0.6) hides nothing. Two: floor(1.2) hides one, and
    // the single visible character goes behind. Three at 50%: one hidden, in the middle.
    expect(maskString('a')).toBe('a');
    expect(maskString('ab')).toBe('*b');
    expect(maskString('abc', '*', 50)).toBe('a*c');
  });

  test('clamps percentages while preserving multi-character masks', () => {
    for (const percent of [100, 150, Infinity, Number.MAX_VALUE]) {
      expect(maskString('hunter2secret', '*', percent)).toBe('*'.repeat(13));
    }
    expect(maskString('abcd', '*', -10)).toBe('abcd');
    expect(maskString('abcd', '*', -Infinity)).toBe('abcd');
    expect(maskString('abc', 'xy', 50)).toBe('axyc');
  });

  test('counts grapheme clusters, so a combining accent stays with its letter', () => {
    // Four characters as a reader sees them, not eight code points: two hidden, one
    // shown whole on each side, accent and all.
    const decomposed = 'e\u0301'.repeat(4);

    expect(maskString(decomposed, '*', 50)).toBe('e\u0301**e\u0301');
  });

  test('hides a multi-code-point emoji behind one mask character', () => {
    // A family, a flag and a skin-tone variant are one character each, so the mask
    // never shows a base emoji with its modifier hidden.
    const family = '👨\u200d👩\u200d👧';
    const flag = '🇺🇸';
    const thumbs = '👍🏽';
    const value = `${family}${flag}${thumbs}abcd`;

    expect(splitCharacters(value)).toHaveLength(7);
    expect(maskString(value, '*', 50)).toBe(`${family}${flag}***cd`);
  });

  test('never cuts inside a character', () => {
    const value = '😀'.repeat(10) + 'secretxx';
    const masked = maskString(value, '*', 60);

    // No lone surrogate anywhere in the output.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        masked,
      ),
    ).toBe(false);
    // Eighteen characters in, eighteen out, counted in code points.
    expect(Array.from(masked)).toHaveLength(18);
    expect(Array.from(masked)[0]).toBe('😀');
  });
});

describe('maskDomain', () => {
  test('matches the datamask package on its own README example', () => {
    expect(maskDomain('example.com', '*', 50)).toBe('ex***le.com');
  });

  test('masks every label but the last', () => {
    expect(maskDomain('mail.example.co.uk', '*', 50)).toBe(
      'm**l.ex***le.*o.uk',
    );
  });

  test('masks a value without a dot as one string', () => {
    expect(maskDomain('localhost', '*', 50)).toBe('lo****ost');
  });

  test('keeps empty labels empty', () => {
    expect(maskDomain('a..b', '*', 50)).toBe('a..b');
  });

  test('keeps the TLD of a fully qualified name readable', () => {
    expect(maskDomain('example.com.')).toBe('e****le.com.');
    expect(maskDomain('example.com.')).toBe(`${maskDomain('example.com')}.`);
    expect(maskDomain('mail.example.co.uk.', '*', 50)).toBe(
      'm**l.ex***le.*o.uk.',
    );
  });

  test('masks a single fully qualified label as a value without a dot', () => {
    expect(maskDomain('localhost.', '*', 50)).toBe('lo****ost.');
  });

  test('keeps the TLD readable past a run of trailing dots', () => {
    expect(maskDomain('example.com..')).toBe(`${maskDomain('example.com')}..`);
    expect(maskDomain('mail.example.co.uk...', '*', 50)).toBe(
      'm**l.ex***le.*o.uk...',
    );
  });

  test('masks a single label before a run of trailing dots as a value without a dot', () => {
    expect(maskDomain('localhost..', '*', 50)).toBe('lo****ost..');
    expect(maskDomain('com.')).toBe(`${maskDomain('com')}.`);
    expect(maskDomain('..', '*', 50)).toBe('..');
  });

  test('masks a single label after a run of leading dots as a value without a dot', () => {
    expect(maskDomain('.internal')).toBe(`.${maskDomain('internal')}`);
    expect(maskDomain('..secret')).toBe(`..${maskDomain('secret')}`);
    expect(maskDomain('.localhost.', '*', 50)).toBe('.lo****ost.');
  });

  test('keeps the TLD readable past a run of leading dots', () => {
    expect(maskDomain('.example.com')).toBe(`.${maskDomain('example.com')}`);
    expect(maskDomain('..mail.example.co.uk', '*', 50)).toBe(
      '..m**l.ex***le.*o.uk',
    );
  });
});

describe('maskEmail', () => {
  test('masks a single-label domain behind a leading dot', () => {
    expect(maskEmail('bob@.corp')).toBe(
      `${maskString('bob', '*', 50)}@.${maskDomain('corp')}`,
    );
    expect(maskEmail('bob@.corp')).not.toContain('corp');
  });

  test('matches the datamask package on its own README examples', () => {
    expect(maskEmail('test@example.com')).toBe('t**t@e****le.com');
    expect(maskEmail('test@example.com', '#', 45, 80)).toBe('t#st@e#####e.com');
  });

  test('masks a value without an @ as one string at the user percent', () => {
    expect(maskEmail('not-an-email', '*', 50)).toBe('not******ail');
  });

  test('takes the domain after the last @, and hides all before it when there are more', () => {
    expect(maskEmail('a@b@c.com')).toBe('***@c.com');
    expect(maskEmail('"a@b"@example.com')).toBe('*****@e****le.com');
    expect(maskEmail('bob@corp.com, sue@corp.com')).toBe(
      `${'*'.repeat(17)}@${maskDomain('corp.com')}`,
    );
    expect(maskEmail('a@b@c.com', null, 0, 0)).toBe('a@b@c.com');
  });

  test('hides text after the hostname instead of reading it as part of the TLD', () => {
    for (const [value, masked] of [
      ['sue@corp.example (Sue Jones)', 's*e@c**p.example (*** *****)'],
      ['sue@corp.example (Sue J. Jones)', 's*e@c**p.example (*** *. *****)'],
      ['sue@corp.example, Sue Jones', 's*e@c**p.example, *** *****'],
      ['sue@corp.example:Jones', 's*e@c**p.e****le:*****'],
      ...[
        '–',
        '—',
        '…',
        '+',
        '~',
        '|',
        '/',
        '、',
        '（',
        '’',
        '。',
        '·',
        '・',
      ].map(
        (separator) =>
          [
            `sue@corp.example${separator}Jones`,
            `s*e@c**p.e****le${separator}*****`,
          ] as const,
      ),
      ['sue@corp.example\nJones', 's*e@c**p.example\n*****'],
      [
        'bob@corp.example, sue@corp.example (Sue Jones)',
        '*********************@c**p.example (*** *****)',
      ],
      ['Sue Jones <sue@corp.example>', '*** ***** <s*e@c**p.example>'],
      [
        '"Sue J. Jones" <sue@corp.example>',
        '"*** *. *****" <s*e@c**p.example>',
      ],
      ['<sue@corp.example>, Sue', '<s*e@c**p.example>, ***'],
      ['contact:sue@corp.example', '*******:s*e@c**p.example'],
      ['@corp.example', '@c**p.example'],
      ['sue@mail.acmecorp+west.com', 's*e@m**l.ac****rp+****.***'],
    ] as const) {
      expect(maskEmail(value)).toBe(masked);
    }

    // A character that is neither punctuation nor a space is hidden with the text after it.
    for (const separator of ['\u200b', '\u200d', '\u00ad', '\0', '©']) {
      expect(maskEmail(`sue@corp.example${separator}Jones`)).toBe(
        's*e@c**p.e****le******',
      );
    }

    expect(maskEmail('sue@corp.example (Sue)', '#')).toBe(
      's#e@c##p.example (###)',
    );
    expect(maskEmail('S <sue@corp.example> (Sue)', null, 0, 0)).toBe(
      'S <sue@corp.example> (Sue)',
    );
  });

  test('hides more of an address that is masked again, never less', () => {
    const once = maskEmail('alice@m.acmeindustries.com');

    expect(once).toBe('a**ce@m.acm********ies.com');
    expect(maskEmail(once)).toBe('a**ce@m.a*m***********.***');
    expect(maskEmail(once, '*', 100, 100)).toBe('*****@*.**************.***');
    expect(maskEmail(once, null, 0, 0)).toBe(once);

    // Masked with another character first.
    expect(
      maskEmail(maskEmail('alice@m.acmeindustries.com', '+'), '*', 0, 100),
    ).toBe('a++ce@*.***++++++++***.***');
  });

  test('hides text that the mask character itself separates from the hostname', () => {
    for (const [value, maskChar, masked] of [
      ['sue@corp.example#Jones', '#', 's#e@c##p.e####le######'],
      ['sue@corp.example#J. Jones', '#', 's#e@c##p.e####le##. #####'],
      ['sue@corp.example#Jane.Doe', '#', 's#e@c##p.e####le#####.###'],
      [
        'sue@corp.example# Jane.Doe',
        '# ',
        's# e@c# # p.example# # # # # .# # # ',
      ],
      ['sue@corp.example+Jones', '+', 's+e@c++p.e++++le++++++'],
      ['sue@corp.example*Jones', '*', 's*e@c**p.e****le******'],
      ['a@b, sue@corp.example#Jones', '#', '########@c##p.e####le######'],
      [
        'sue@corp.example(Jones)',
        '(-)',
        's(-)e@c(-)(-)p.e(-)(-)(-)(-)le((-)(-)(-)(-)(-))',
      ],
    ] as const) {
      expect(maskEmail(value, maskChar)).toBe(masked);
    }

    // No mask character at all is not one that the text after the hostname starts with.
    expect(maskEmail('sue@corp.example (Sue)', '')).toBe('se@cp.example ()');
  });

  test('keeps masking a whole hostname as maskDomain does', () => {
    for (const host of [
      'corp.example.',
      'mail.my-corp.co.uk',
      '_dmarc.corp.example',
      'münchen.example',
      'mu\u0308nchen.example',
      'xn--mnchen-3ya.example',
      '[192.168.1.20]',
      '[IPv6:2001:db8::1]',
    ]) {
      expect(maskEmail(`@${host}`)).toBe(`@${maskDomain(host)}`);
      expect(maskEmail(`@${host}`, '*', 100, 100)).toBe(
        `@${maskDomain(host, '*', 100)}`,
      );
    }
  });

  test('hides more, not less, of a hostname with a character it takes for the end of one', () => {
    for (const host of [
      'i❤️corp.example',
      'mail‑server.example',
      'نامه\u200cای.example',
      'mail.excel·lent.cat',
      'mail.example．co.jp',
      'mail.example。co。jp',
    ]) {
      expect(maskEmail(`@${host}`, '*', 100, 100)).not.toMatch(/[\p{L}\p{N}]/u);
    }

    expect(maskEmail('sue@mail.excel·lent.cat')).toBe(
      's*e@m**l.e***l·****.***',
    );
  });

  test('masks an empty local part or an empty domain as empty', () => {
    expect(maskEmail('@example.com')).toBe('@e****le.com');
    expect(maskEmail('user@')).toBe('u**r@');
  });

  test('keeps an astral local part whole', () => {
    const masked = maskEmail('😀😀😀😀😀😀@example.com');

    expect(masked.endsWith('@e****le.com')).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(masked)).toBe(false);
  });
});

describe('datamask', () => {
  test('exposes the original API shape', () => {
    expect(datamask.string).toBe(maskString);
    expect(datamask.domain).toBe(maskDomain);
    expect(datamask.email).toBe(maskEmail);
    expect(datamask.email('test@example.com')).toBe('t**t@e****le.com');
  });
});

test('rejects non-number percentages from JavaScript callers', () => {
  for (const percent of ['50%', '50', {}, false]) {
    expect(() =>
      maskString('secret-value', '*', percent as unknown as number),
    ).toThrow(TypeError);
    expect(() =>
      maskEmail('secret@example.com', '*', percent as unknown as number),
    ).toThrow(TypeError);
    expect(() =>
      maskDomain('secret.example', '*', percent as unknown as number),
    ).toThrow(TypeError);
  }
});

test('lone surrogate mask characters cannot produce malformed output', () => {
  expect(maskString('secret', '\ud800', 100)).toBe('******');
  expect(maskString('secret', '\udc00', 100)).toBe('******');
  expect(maskString('secret', '😀', 100)).toBe('😀'.repeat(6));
});

test('a quoted local part is masked as one, punctuation included', () => {
  expect(maskEmail('"!!!"@example.com', '*', 100, 100)).toBe(
    '*****@*******.com',
  );
  expect(maskEmail('"john doe"@example.com', '*', 100)).toBe(
    '**********@e****le.com',
  );
  expect(maskEmail('Sue "john doe"@example.com', '*', 100)).toBe(
    '*** **********@e****le.com',
  );
  expect(maskEmail('"@example.com', '*', 100)).toBe('*@e****le.com');
  expect(maskEmail(String.raw`"!!!\"abc"@example.com`, '*', 100)).toBe(
    '**********@e****le.com',
  );
  expect(maskEmail(String.raw`"Sue\\" "abc"@example.com`, '*', 100)).toBe(
    String.raw`"***\\" *****@e****le.com`,
  );
});
