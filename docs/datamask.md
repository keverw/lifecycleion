# datamask

Mask emails, domains and plain strings: a proportion of each is hidden behind a mask character and the ends are left readable. The successor to the `datamask` npm package, with the same three functions, arguments and defaults, counting in characters as a reader sees them rather than UTF-16 code units, so a cut never lands inside an emoji and a multi-code-point emoji hides behind one mask character.

<!-- toc -->

- [Usage](#usage)
- [API](#api)
  - [maskString](#maskstring)
  - [maskDomain](#maskdomain)
  - [maskEmail](#maskemail)
  - [datamask](#datamask)
- [Characters, Not Code Units](#characters-not-code-units)
  - [splitCharacters](#splitcharacters)
- [Untrusted Settings](#untrusted-settings)

<!-- tocstop -->

## Usage

```typescript
import { maskString, maskDomain, maskEmail } from 'lifecycleion/datamask';
```

Every function takes the value first, then the mask character (default `*`), then how much to hide as a percentage. The visible remainder is split as evenly as it can be, the shorter half in front.

## API

### maskString

Masks `percent` of a string (default `60`).

```typescript
maskString("I'm a string!", '*', 30); // "I'm a***ring!"
maskString('hunter2secret'); // 'hun*******ret'
maskString(''); // ''
```

### maskDomain

Masks every label of a hostname but the last, keeping the dots. Default `percent` is `60`. A value with no dot is masked as one string. Trailing dots - a fully qualified name's, or a run of them - do not change which label is the last, so `example.com.` keeps `com` readable. Leading dots are skipped the same way, so a single label with only dots around it - `localhost.`, `.internal`, `..secret` - is masked like a value with no dot.

```typescript
maskDomain('example.com', '*', 50); // 'ex***le.com'
maskDomain('mail.example.co.uk', '*', 50); // 'm**l.ex***le.*o.uk'
```

### maskEmail

Masks the local part at `userPercent` (default `50`) and the domain, through `maskDomain`, at `domainPercent` (default `60`), keeping the `@` between them. The domain starts after the last `@`. A value with more than one can hold several addresses, so everything before the last `@` is hidden: `a@b@c.com` gives `***@c.com`. Text around the address, such as a display name, is hidden too, leaving its spaces and punctuation. A `userPercent` of `0` hides nothing before the `@`, and a `domainPercent` of `0` nothing after it.

The hostname is made of letters, digits, `.`, `-` and `_`. When other text is joined to it with no space, as in `test@example.com#Sue`, the last label is masked too, since it may not be the end of the name. That includes an internationalized name with any other character in it. A value with no `@` is masked as one string at `userPercent`.

```typescript
maskEmail('test@example.com'); // 't**t@e****le.com'
maskEmail('test@example.com', '#', 45, 80); // 't#st@e#####e.com'
maskEmail('Sue Jones <test@example.com>'); // '*** ***** <t**t@e****le.com>'
```

### datamask

The original package's API shape, for a caller moving off it without renaming every call.

```typescript
import { datamask } from 'lifecycleion/datamask';

datamask.string("I'm a string!", '*', 30); // "I'm a***ring!"
datamask.domain('example.com', '*', 50); // 'ex***le.com'
datamask.email('test@example.com'); // 't**t@e****le.com'
```

## Characters, Not Code Units

The masks count in characters as a reader sees them, so an emoji-heavy value comes back with every character whole and each hidden one behind exactly one mask character: the `datamask` package indexed by UTF-16 code unit and could leave a lone surrogate at the seam. Where the runtime has `Intl.Segmenter` (Node, Bun, every current browser) a character is a grapheme cluster - a family emoji built from several code points and joiners, a flag, a skin-tone variant, or `e` plus a combining accent is one character. Without it, a character is a code point, which still never splits a surrogate pair but can show the base of a cluster with its modifier masked.

### splitCharacters

The splitter the masks use, exported so a caller sizing a value before masking it counts the same units the mask will.

```typescript
splitCharacters('👨‍👩‍👧🇺🇸ab'); // ['👨‍👩‍👧', '🇺🇸', 'a', 'b']
```

## Untrusted Settings

`percent` is clamped to `0`–`100`, including infinities. `NaN` throws a `RangeError`. Values above `100` mask the entire string. `maskChar` is repeated once per hidden character, so a multi-character mask lengthens the output.

Non-number percentages (for example, `"50%"` from JavaScript configuration) throw `TypeError`. A lone surrogate in `maskChar` is replaced with `*`, while valid emoji masks remain intact.
