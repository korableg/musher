import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { SbxConfig } from '../src/config/model.ts';
import { EventQueue } from '../src/core/queue.ts';
import { AnthropicProvider } from '../src/provider/anthropic/index.ts';
import { CodexClient } from '../src/provider/openai/codex_client.ts';
import { removeRunSandbox, sbxCli, SbxRuntime } from '../src/runtime/sbx.ts';
import { agentRun, agentSpec } from './containers.ts';
import { tempDir } from './toy.ts';

const template = process.env.MUSHER_SKILL_TEST_TEMPLATE;

test.skipIf(!template)(
  'the target image discovers visible and model-only plugin skills without a model turn',
  async () => {
    const dir = tempDir('musher-skills-image-');
    const repo = join(dir, 'workspace');
    const source = join(dir, 'catalog');
    const skill = 'inventory-probe';
    const hidden = 'model-only-probe';
    const id = { id: 'native-inventory', stateDir: join(dir, 'state'), repo };
    const config = SbxConfig.parse({
      template,
      pull: 'never',
      secrets: [],
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    });
    const homes = { CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude') };
    mkdirSync(repo);
    mkdirSync(join(source, skill), { recursive: true });
    writeFileSync(
      join(source, skill, 'SKILL.md'),
      '---\nname: inventory-probe\ndescription: Inventory check.\n---\nRead reference.txt.\n',
    );
    writeFileSync(join(source, skill, 'reference.txt'), 'The bundled relative asset.\n');
    mkdirSync(join(source, hidden));
    writeFileSync(
      join(source, hidden, 'SKILL.md'),
      `---\nname: ${hidden}\ndescription: Model-only inventory check.\nuser-invocable: false\n---\nUse local references.\n`,
    );
    const runtime = new SbxRuntime(config, {
      run: id,
      skillsRoot: source,
      shared: Object.values(homes),
      env: homes,
      runtimeEnvironment: async () => ({ env: {}, secret: { ANTHROPIC_API_KEY: 'local-test' } }),
    });
    try {
      const run = agentRun(agentSpec('read', { skills: [skill, hidden], model: 'sonnet' }), repo);
      const prepared = await runtime.prepare(run);
      const plugin = prepared.skillPlugin!;
      const prompt = new EventQueue<SDKUserMessage>();
      const abort = new AbortController();
      const options = new AnthropicProvider({ plugins: [] }).options(
        { ...run, skillPlugin: plugin },
        prepared.launch,
        abort,
      );
      const session = query({ prompt, options });
      try {
        prompt.push({ type: 'user', message: { role: 'user', content: '/cost' }, parent_tool_use_id: null });
        let initialized = false;
        let succeeded = false;
        for await (const message of session) {
          if (message.type === 'system' && message.subtype === 'init') {
            expect(message.plugins).toContainEqual(expect.objectContaining({ name: 'musher-shared', path: plugin }));
            expect(message.skills).toContain('musher-shared:' + skill);
            expect(message.skills).not.toContain('musher-shared:' + hidden);
            const { skills } = await session.getContextUsage({ detail: 'summary' });
            expect(skills?.skillFrontmatter).toContainEqual(
              expect.objectContaining({
                name: 'musher-shared:' + hidden,
                source: 'plugin',
                path: join(plugin, 'skills', hidden, 'SKILL.md'),
              }),
            );
            initialized = true;
          }
          if (message.type === 'result') {
            expect(message.usage.input_tokens).toBe(0);
            expect(message.usage.output_tokens).toBe(0);
            succeeded = message.subtype === 'success' && !message.is_error;
            prompt.close();
          }
        }
        expect(initialized && succeeded).toBe(true);
      } finally {
        prompt.close();
        session.close();
      }
      const codex = CodexClient.spawn(prepared.launch.argv(['codex', 'app-server', '--listen', 'stdio://']), {
        ...process.env,
        ...prepared.launch.env,
      });
      try {
        await codex.request('initialize', {
          clientInfo: { name: 'musher', title: 'musher', version: '0.1.0' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        });
        codex.notify('initialized');
        const root = join(plugin, 'skills');
        await codex.request('skills/extraRoots/set', { extraRoots: [root] });
        const { data } = await codex.request('skills/list', { cwds: [repo], forceReload: true });
        const inventory = data.find((entry) => entry.cwd === repo)?.skills ?? [];
        const matchingNames = inventory.filter((item) => item.name === skill || item.name === `musher-shared:${skill}`);
        expect(matchingNames).toContainEqual(
          expect.objectContaining({ enabled: true, path: join(root, skill, 'SKILL.md') }),
        );
      } finally {
        await codex.close();
      }
      const sqlite = await sbxCli(config.binary)(
        prepared.launch
          .argv([
            'sh',
            '-ec',
            'test -n "$CODEX_SQLITE_HOME" && ls "$CODEX_SQLITE_HOME"/*.sqlite && ! ls "$CODEX_HOME"/*.sqlite 2>/dev/null',
          ])
          .slice(1),
        prepared.launch.env,
      );
      expect(sqlite.code).toBe(0);
      expect(sqlite.out).toContain('/state_');
    } finally {
      await runtime.stop();
      await removeRunSandbox(config, id);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  180_000,
);
