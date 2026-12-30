/**
 * What a Dockerfile says of the container it makes (ADR 0039, section 1): the ports it exposes and
 * the volumes it declares, in its last stage. Pure and linear: a file is hostile input, at most
 * 64 KiB. This is not a build: what depends on one is reported as unknown, never guessed.
 */
export interface DockerfileFacts {
  /** The TCP ports of the last stage, in the order it exposes them. */
  readonly ports: readonly number[];
  /** Whether it exposes something this cannot read: a range, or a variable set outside the file. */
  readonly unknownPort: boolean;
  /** The paths of the last stage's `VOLUME`, as written. */
  readonly volumes: readonly string[];
}

/** A key absent from the map was never set; an explicit `undefined` means set to an unresolved value. */
type Variables = Map<string, string | undefined>;
type ReadonlyVariables = ReadonlyMap<string, string | undefined>;

interface Stage {
  readonly name: string;
  readonly variables: Variables;
  readonly ports: Set<number>;
  readonly volumes: Set<string>;
  unknownPort: boolean;
}

/** Docker's official web servers, which expose port 80 themselves. */
const WEB_SERVERS = /^(?:docker\.io\/)?(?:library\/)?(?:nginx|httpd|caddy)(?:[:@]|$)/;

export function dockerfileFacts(text: string): DockerfileFacts {
  const globals: Variables = new Map();
  const stages = new Map<string, Stage>();
  let stage: Stage | undefined;
  for (const { keyword, rest } of instructions(text)) {
    if (keyword === 'FROM') {
      const given = words(rest).filter((word) => !word.startsWith('--'));
      const from = expand(given.at(0) ?? '', globals) ?? '';
      const name = given.at(1)?.toUpperCase() === 'AS' ? given.at(2) : undefined;
      stage = stageFrom(stages.get(from.toLowerCase()), name ?? '');
      if (WEB_SERVERS.test(from)) stage.ports.add(80);
      if (stage.name) stages.set(stage.name.toLowerCase(), stage);
    } else if (keyword === 'ARG') {
      for (const word of words(rest)) argument(word, stage?.variables ?? globals, globals);
    } else if (!stage) continue;
    else if (keyword === 'ENV') environment(rest, stage.variables);
    else if (keyword === 'EXPOSE') {
      for (const word of words(rest)) expose(expand(word, stage.variables), stage);
    } else if (keyword === 'VOLUME') {
      for (const word of listed(rest)) {
        const path = expand(word, stage.variables);
        if (path) stage.volumes.add(path);
      }
    }
  }
  return {
    ports: [...(stage?.ports ?? [])],
    unknownPort: stage?.unknownPort ?? false,
    volumes: [...(stage?.volumes ?? [])],
  };
}

/** A stage starts with what the stage it continues has. */
function stageFrom(parent: Stage | undefined, name: string): Stage {
  return {
    name,
    variables: new Map(parent?.variables),
    ports: new Set(parent?.ports),
    volumes: new Set(parent?.volumes),
    unknownPort: parent?.unknownPort ?? false,
  };
}

function expose(value: string | undefined, stage: Stage): void {
  const [port = '', protocol = 'tcp'] = (value ?? '').split('/');
  if (protocol.toLowerCase() === 'udp') return;
  const number = /^\d{1,5}$/.test(port) ? Number(port) : 0;
  if (number > 0 && number <= 65_535) stage.ports.add(number);
  else stage.unknownPort = true;
}

/** `NAME=value`, or `NAME`, which takes the value given before the first stage. */
function argument(word: string, into: Variables, globals: ReadonlyVariables): void {
  const equals = word.indexOf('=');
  if (equals < 0) {
    if (globals.has(word)) into.set(word, globals.get(word));
    return;
  }
  const name = word.slice(0, equals);
  if (name) into.set(name, expand(word.slice(equals + 1), into));
}

/** `NAME=value …`, or the older `NAME value`. */
function environment(rest: string, into: Variables): void {
  const all = words(rest);
  if (all[0]?.includes('=')) {
    // Docker evaluates every assignment in one ENV instruction against the starting values.
    const staged: Array<readonly [string, string | undefined]> = [];
    for (const word of all) {
      const equals = word.indexOf('=');
      if (equals <= 0) continue;
      staged.push([word.slice(0, equals), expand(word.slice(equals + 1), into)]);
    }
    for (const [name, value] of staged) into.set(name, value);
    return;
  }
  if (all[0]) into.set(all[0], expand(all.slice(1).join(' '), into));
}

/** The value with its variables replaced; undefined when one of them is not known here. */
function expand(value: string, variables: ReadonlyVariables): string | undefined {
  let missing = 0;
  const text = value.replace(
    /\$(?:\{([A-Za-z_]\w*)(?::?-([^{}]*))?\}|([A-Za-z_]\w*))/g,
    (_, braced?: string, fallback?: string, plain?: string) => {
      const key = braced ?? plain ?? '';
      const found = variables.has(key) ? variables.get(key) : fallback;
      if (found === undefined) missing++;
      return found ?? '';
    },
  );
  // A variable can hold another one's text: bounded, since every value comes from one file.
  return missing === 0 && !text.includes('$') && text.length <= 4096 ? text : undefined;
}

/** A JSON array of strings, or words. */
function listed(rest: string): string[] {
  if (!rest.startsWith('[')) return words(rest);
  try {
    const value: unknown = JSON.parse(rest);
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Words separated by spaces, their quotes removed. */
function words(text: string): string[] {
  const found: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  for (const character of text) {
    if (quote) {
      if (character === quote) quote = '';
      else word += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (character === ' ' || character === '\t') {
      if (started) found.push(word);
      word = '';
      started = false;
    } else {
      word += character;
      started = true;
    }
  }
  if (started) found.push(word);
  return found;
}

/** Each instruction on one line: continued lines joined, comments and here-documents left out. */
function* instructions(text: string): Generator<{ keyword: string; rest: string }> {
  const lines = text.split('\n');
  let parts: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? '').trim();
    if (line.startsWith('#') || line === '') continue;
    if (line.endsWith('\\')) {
      parts.push(line.slice(0, -1));
      continue;
    }
    const whole = [...parts, line].join(' ').trim();
    parts = [];
    const space = whole.search(/\s/);
    if (space < 0) continue;
    const keyword = whole.slice(0, space).toUpperCase();
    const rest = whole.slice(space).trim();
    if (keyword === 'RUN' || keyword === 'COPY' || keyword === 'ADD') {
      // The lines of a here-document are a file or a script, which can look like instructions.
      for (const [, , end = ''] of rest.matchAll(/<<-?(["']?)([A-Za-z_]\w*)\1/g)) {
        do index++;
        while (index < lines.length && (lines[index] ?? '').trim() !== end);
      }
      continue;
    }
    yield { keyword, rest };
  }
}
