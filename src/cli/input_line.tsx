/** @jsxRuntime automatic @jsxImportSource react — whatever tsconfig the runner finds (a scenario's, the cwd's) */

/**
 * The input line while agents work: the bottom rule with the keys in it (and who waits for a reply, or the pause),
 * under the status rows (`children`) — which are given the message being typed and put it in their middle (the
 * shell's: between the agents' rows and the stages, where a form's prompt is), the rule naming its keys while it is
 * open. Idle: Ctrl+T opens a message — to the agent waiting for a reply, else to the supervisor (without one,
 * to the agents at work); Tab picks another recipient, the current agent first; Ctrl+V attaches the clipboard's
 * content, a file dropped is attached (idle, either opens a message with it); Enter sends it, Shift+Enter
 * (Option+Enter) starts a new line — a message is several lines, ↑/↓ move between them, a pasted newline stays one, a
 * big paste (3+ lines, over 500 characters) is a mask (`[вставка #1: 42 строки]`) sent in full — Esc drops it (its
 * attachments too). Esc pauses the run (Enter goes on, Ctrl+C stops it as ever); Ctrl+R shows or hides the agents'
 * thinking; Ctrl+S, and Ctrl+S again to confirm, passes by the step at work — offered only when it may be
 * (`Dispatcher.canSkip`), else refused at once, with no confirmation; Enter answers an agent waiting in a dialog with
 * "go on". What each key asks of the engine, and the rule's keys in their order with its lead, are the `Dispatcher`'s:
 * the line tells it what the view has (a worktree for Ctrl+O, attachments for Ctrl+V) and shows the list it gives,
 * adding none; only the skip's confirmation, in the rule's place, has keys of the line's own.
 */

import { Box, Text, useInput, usePaste, type Key } from 'ink';
import { useEffect, useReducer, useState, type ReactElement, type ReactNode } from 'react';
import type { Addressee } from '../engine/api.ts';
import { fit, paint } from './ansi.ts';
import { droppedPaths } from './compose.ts';
import type { Dispatcher } from './dispatch.ts';
import { joinKeys, keyRule, Rows, typedRows, useColumns, useComposer, useTypingCursor } from './inputs.tsx';
import { MESSAGE_KEY, PASTE_KEY, SKIP_KEY, THINKING_KEY } from './keys.ts';

const CONFIRM_SKIP = ['Ctrl+S — да', 'другая клавиша — нет']; // after Ctrl+S: the question's keys

export function InputLine({
  dispatcher,
  node = null,
  onThinking,
  editor = false,
  children = (message) => message,
}: {
  dispatcher: Dispatcher;
  node?: string | null;
  onThinking: () => void;
  editor?: boolean; // Ctrl+O has a worktree to open: its key shown
  /** The status rows over the rule, with the message being typed (null: none) where they put it; none: the message. */
  children?: (message: ReactNode) => ReactNode;
}): ReactElement {
  const [typing, setTyping] = useState(false);
  const [skipping, setSkipping] = useState(false); // Ctrl+S pressed once: asks to confirm
  const [to, setTo] = useState<Addressee | undefined>(undefined); // the message's addressee (none: the engine's choice)
  const text = useComposer('');
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => dispatcher.subscribe(refresh), [dispatcher]);
  const open = () => {
    text.reset();
    setTo(undefined);
    setTyping(true);
  };
  usePaste((pasted) => {
    if (!typing && (text.attacher === null || droppedPaths(pasted) === null)) return; // idle, text goes nowhere
    if (!typing) open(); // a file dropped: a message with it
    text.paste(pasted);
  });
  const close = (sent: boolean) => {
    if (sent) text.reset();
    else text.drop();
    setTo(undefined);
    setTyping(false);
  };
  // Ctrl+S pressed once: Ctrl+S again passes the step by, any other key doesn't
  const confirmingSkip = (input: string, key: Key) => {
    setSkipping(false);
    if (key.ctrl && input === SKIP_KEY) dispatcher.skip();
  };
  const command = (input: string) => {
    if (input === MESSAGE_KEY) open();
    else if (input === PASTE_KEY && text.attacher) {
      open();
      text.clipboard();
    } else if (input === THINKING_KEY) onThinking();
    else if (input === SKIP_KEY) {
      if (dispatcher.canSkip) setSkipping(true);
      else dispatcher.skip(); // the engine's refusal, at once
    }
  };
  const idle = (_input: string, key: Key) => {
    // Enter: the pause over, or an agent waiting in a dialog told to go on
    if (key.return) return dispatcher.paused ? dispatcher.unpause() : dispatcher.dispatch('');
    if (key.escape && !key.meta && !dispatcher.paused) dispatcher.pause();
  };
  const typed = (input: string, key: Key) => {
    if (key.escape) return close(false);
    if (key.tab) return setTo((now) => dispatcher.next(now));
    if (key.ctrl && input === PASTE_KEY) return text.clipboard();
    if (key.return && (key.meta || key.shift)) return text.insert('\n');
    if (key.return) {
      dispatcher.dispatch(text.expanded(), to);
      return close(true);
    }
    text.key(input, key, input && !key.ctrl && !key.meta ? input.replace(/\r\n?/g, '\n') : '');
  };
  useInput((input, key) => {
    if (skipping) return confirmingSkip(input, key);
    if (key.ctrl && !typing) return command(input); // while a message is typed, Ctrl+T/S/R do nothing (Ctrl+A/E edit)
    if (typing) typed(input, key);
    else idle(input, key);
  });
  const { prompt, keys } = typing ? dispatcher.typing(to, text.attacher !== null) : dispatcher.idle(editor);
  const columns = useColumns();
  const at = useTypingCursor(typing && !skipping, prompt + text.shown.before);
  // the lead names who waits for a reply, or the pause; the message typed has its prompt in its own row
  const lead = typing ? '' : dispatcher.paused ? paint(prompt, 'bold', 'yellow') : prompt;
  const asking = paint(node ? `Пропустить шаг ${node}?` : 'Пропустить шаг?', 'bold', 'yellow');
  const message = typing ? (
    <Box ref={at} flexDirection="column">
      <Rows rows={typedRows(prompt + text.shown.painted, columns)} />
    </Box>
  ) : null;
  return (
    <>
      {children(message)}
      <Text>
        {skipping ? fit(`${asking} ${paint(joinKeys(CONFIRM_SKIP), 'dim')}`, columns) : keyRule(keys, columns, lead)}
      </Text>
    </>
  );
}
