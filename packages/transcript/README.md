# @dynobox/transcript

Parse raw Dynobox harness transcripts into a normalized event model.

> **Note:** The code in this subpackage is fully AI-written.

## Usage

```ts
import {parseTranscript} from '@dynobox/transcript';

const transcript = parseTranscript('claude-code', rawJsonl);
```

Supports `claude-code`, `codex`, `opencode`, `pi`, `cursor`, and `antigravity`, with a generic `raw` event fallback for any other harness id. `parseTranscript` never throws.
