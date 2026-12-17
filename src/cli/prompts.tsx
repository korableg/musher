/** @jsxRuntime automatic @jsxImportSource react — whatever tsconfig the runner finds (a scenario's, the cwd's) */

/**
 * A form's question at the bottom of the terminal (`Screen.prompt`): a line to type, several lines, or a list to pick
 * from. The keys each one answers to go into the shell's bottom rule (`Keys`), as parts in priority order (`keys.ts`);
 * the inputs are `inputs.tsx`'s.
 */

import { Box, Text, useInput, usePaste } from 'ink';
import { useContext, useState, type ReactElement } from 'react';
import { LIST_INDENT, type Picked, type SelectRequest } from './form.ts';
import { Attaching, KeysRow, LineEdit, useKeys } from './inputs.tsx';
import { lineKeys, pasteKey } from './keys.ts';
import type { Prompt } from './screen.ts';

/** One question of a form: its label and the answer being typed. */
export function PromptView({ prompt }: { prompt: Prompt }): ReactElement {
  if (prompt.kind === 'select') {
    return (
      <Box flexDirection="column">
        {(prompt.header ?? []).map((line, i) => (
          <Text key={i}>{line}</Text>
        ))}
        <SelectList list={prompt} onPick={prompt.resolve} />
      </Box>
    );
  }
  if (prompt.kind === 'multiline')
    return <MultilinePrompt label={prompt.label} cancellable={prompt.cancellable} onSubmit={prompt.resolve} />;
  return <LinePrompt label={prompt.label} initial={prompt.initial} onSubmit={prompt.resolve} />;
}

/** The keys of a form's line editor: Enter answers; `leave` — the parts that leave it, right after Enter. */
function answerKeys(leave: readonly string[], attaches: boolean): string[] {
  return lineKeys('Enter — ответить', leave, attaches);
}

/** One line to type (Shift+Enter: a new line in it); the label's last line stands before the text. */
function LinePrompt({
  label,
  initial,
  onSubmit,
}: {
  label: string;
  initial: string;
  onSubmit: (text: string) => void;
}): ReactElement {
  const keys = answerKeys([], useContext(Attaching) !== null);
  const ruled = useKeys(keys);
  const [head, last] = splitLabel(label);
  return (
    <Box flexDirection="column">
      {head ? <Text>{head}</Text> : null}
      <LineEdit label={`${last}${label.endsWith(' ') ? '' : ': '}`} initial={initial} onSubmit={onSubmit} />
      {ruled ? null : <KeysRow keys={keys} />}
    </Box>
  );
}

function MultilinePrompt({
  label,
  cancellable,
  onSubmit,
}: {
  label: string;
  cancellable?: boolean;
  onSubmit: (text: string) => void;
}): ReactElement {
  const paste = pasteKey(useContext(Attaching) !== null);
  const keys = cancellable
    ? ['Enter — новая строка', 'Ctrl+D — готово', 'Esc — назад', ...paste]
    : ['Enter — новая строка', 'Esc Enter или Ctrl+D — готово', 'Ctrl+C — выход', ...paste];
  const ruled = useKeys(keys);
  return (
    <Box flexDirection="column">
      <Text>{label}</Text>
      {ruled ? null : <KeysRow keys={keys} />}
      <LineEdit
        label=""
        initial=""
        multiline
        onSubmit={onSubmit}
        onCancel={cancellable ? () => onSubmit('') : undefined}
      />
    </Box>
  );
}

function splitLabel(label: string): [string, string] {
  const at = label.lastIndexOf('\n');
  return at < 0 ? ['', label] : [label.slice(0, at), label.slice(at + 1)];
}

/** What the developer's own answer opened with: its editor's label, the paste that opened it (null: none). */
interface Own {
  label: string;
  pasted: string | null;
}

const OWN_LABEL = 'ответ'; // the own answer's editor, opened from the `other` row

/** The cursor's row starts with `›` in the indent's last columns: as wide as `LIST_INDENT`, the label stays put. */
const LIST_CURSOR = `${LIST_INDENT.slice(0, -2)}› `;

/**
 * A question's options (a form's choices, a yes/no — the request, `list`): ↑↓ move, a digit puts the cursor on its
 * option (the first nine: the hint says `1–9` past them), Enter picks; other typed keys do nothing. The developer's
 * own answer opens by Enter on its row — `other`, after the options and unnumbered (the editor labelled `ответ`), or
 * an option that `opens`, in its place and numbered (labelled with the option) — or by a paste (into `other`'s, if
 * there is one); Esc there, or Enter on nothing, is back to the list. A `danger` row is red, an `action` row (no
 * decision: a block to read, a text to edit) dim unless the cursor is on it. `mark` follows the initial row.
 */
function SelectList({ list, onPick }: { list: SelectRequest; onPick: (picked: Picked) => void }): ReactElement {
  const { options, initial, other, mark = 'рекомендую' } = list;
  const rows = options.length + (other === null ? 0 : 1); // the options and the own answer
  const [cursor, setCursor] = useState(Math.min(Math.max(initial, 0), rows - 1));
  const [own, setOwn] = useState<Own | null>(null); // the own answer, open
  const attaches = useContext(Attaching) !== null;
  // the label of the own answer the row opens: the `other` row's, the option's that `opens`; null — the row answers
  const ownOf = (row: number): string | null => {
    const option = options[row];
    if (option === undefined) return other !== null && row === options.length ? OWN_LABEL : null;
    return option.opens ? option.label : null;
  };
  const pasting = other === null ? options.findIndex((o) => o.opens) : options.length; // the row a paste opens
  usePaste((pasted) => {
    if (own !== null) return; // the editor's
    const label = ownOf(pasting);
    if (label !== null) setOwn({ label, pasted }); // the editor takes it as a paste: a mask if big
  });
  useInput((input, key) => {
    if (own !== null || (key.ctrl && input === 'c')) return; // the editor's; the shell's
    if (key.upArrow) return setCursor((c) => (c + rows - 1) % rows);
    if (key.downArrow || key.tab) return setCursor((c) => (c + 1) % rows);
    if (key.return) {
      const label = ownOf(cursor);
      return label === null ? onPick({ index: cursor }) : setOwn({ label, pasted: null });
    }
    if (/^\d$/.test(input) && Number(input) >= 1 && Number(input) <= options.length) setCursor(Number(input) - 1);
  });
  const digits = Math.min(options.length, 9); // a digit is one key: the rows past the ninth by ↑↓ only
  const keys =
    own !== null
      ? answerKeys(['Esc — назад к вариантам'], attaches)
      : [options.length > 1 ? `↑↓ или 1–${digits} — выбор` : '↑↓ — выбор', 'Enter — ответ'];
  const ruled = useKeys(keys);
  if (own !== null) {
    return (
      <Box flexDirection="column">
        {ruled ? null : <KeysRow keys={keys} indent={LIST_INDENT} />}
        <OwnAnswer
          label={own.label}
          pasted={own.pasted}
          onSubmit={(text) => (text.trim() ? onPick({ text }) : setOwn(null))}
          onBack={() => setOwn(null)}
        />
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      {Array.from({ length: rows }, (_, row) => {
        const at = row === cursor;
        const option = options[row]; // none: the `other` row
        const red = option?.tone === 'danger';
        const label = option?.label ?? other ?? '';
        return (
          <Text
            key={row}
            color={red ? 'red' : at ? 'cyan' : undefined}
            bold={at}
            dimColor={!at && option?.tone === 'action'}
          >
            {at ? LIST_CURSOR : LIST_INDENT}
            {option ? `${row + 1}) ` : ''}
            {ownOf(row) === null ? label : `✎ ${label}…`}
            {row === initial && mark ? (
              <Text color="green">
                {'  ← '}
                {mark}
              </Text>
            ) : null}
          </Text>
        );
      })}
      {ruled ? null : <KeysRow keys={keys} indent={LIST_INDENT} />}
    </Box>
  );
}

/** The developer's own answer: a line editor labelled `label`, that Esc leaves (`pasted`: the paste that opened it). */
function OwnAnswer({
  label,
  pasted,
  onSubmit,
  onBack,
}: {
  label: string;
  pasted: string | null;
  onSubmit: (text: string) => void;
  onBack: () => void;
}): ReactElement {
  useInput((_input, key) => {
    if (key.escape) onBack();
  });
  return <LineEdit label={`${LIST_INDENT}${label}: `} initial="" paste={pasted ?? undefined} onSubmit={onSubmit} />;
}
