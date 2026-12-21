import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  deserializeMessage,
  type JSONRPCMessage,
  type JSONRPCResponse,
} from '@modelcontextprotocol/server';

const fixturePath = fileURLToPath(new URL('./test-fixtures/stdio-server.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const PERFORMANCE_JOB_ID = 'bd6128e1-d410-4a61-a90e-dfbd6a86167e';
// Spawning Bun/mise child processes is slow under parallel CI load; Bun's 5 s default is too tight.
const SPAWN_TEST_TIMEOUT_MS = 30_000;
const configuration = JSON.parse(
  await readFile(new URL('../../../.mcp.json', import.meta.url), 'utf8')
) as {
  mcpServers: { stock_checker: { command: string; args: string[] } };
};
const configuredServer = configuration.mcpServers.stock_checker;
const configuredCommand = Bun.which(configuredServer.command);

describe('MCP stdio', () => {
  // biome-ignore-start lint/suspicious/noMisplacedAssertion: Biome does not recognise test.skipIf(...)(...) as a test call; these assertions run inside the test
  test.skipIf(!configuredCommand)(
    'initializes and discovers tools through the configured mise task without analysis or sending',
    async () => {
      const client = new Client({ name: 'configured-mise-stdio-test', version: '1.0.0' });
      const transport = new StdioClientTransport({
        command: configuredCommand ?? configuredServer.command,
        args: configuredServer.args,
        cwd: repositoryRoot,
        stderr: 'pipe',
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined
            )
          ),
          MISE_TASK_RUN_AUTO_INSTALL: 'false',
        },
      });
      // Discard provider/private configuration diagnostics instead of exposing them in test output.
      transport.stderr?.on('data', () => {});
      try {
        await client.connect(transport);
        expect(client.getServerVersion()?.name).toBe('stock-checker');
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(12);
        expect(tools.find((tool) => tool.name === 'screen_stocks')).toMatchObject({
          inputSchema: { properties: { notifyWhatsApp: { type: 'boolean', default: false } } },
        });
      } catch {
        throw new Error('Configured mise MCP stdio did not initialize and discover tools.');
      } finally {
        await client.close();
      }
    },
    SPAWN_TEST_TIMEOUT_MS
  );
  // biome-ignore-end lint/suspicious/noMisplacedAssertion: Biome does not recognise test.skipIf(...)(...) as a test call; these assertions run inside the test

  test(
    'SDK client discovers and calls the tool while console logs stay on stderr',
    async () => {
      const client = new Client({ name: 'stdio-test', version: '1.0.0' });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [fixturePath],
        cwd: repositoryRoot,
        stderr: 'pipe',
      });
      let stderr = '';
      let yahooFailureLogged: () => void = () => {};
      const yahooFailureOnStderr = new Promise<void>((resolve) => {
        yahooFailureLogged = resolve;
      });
      transport.stderr?.on('data', (data) => {
        stderr += String(data);
        if (stderr.includes('Failed to fetch historical prices from Yahoo')) yahooFailureLogged();
      });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(12);
        expect(tools[0]?.name).toBe('analyze_stock');
        expect(tools[1]?.name).toBe('open_stock_dashboard');
        expect(tools[3]?.name).toBe('screen_stocks');
        expect(tools[8]?.name).toBe('get_market_screen_performance');
        expect(tools[9]?.name).toBe('refresh_market_screen_performance');
        expect(
          await client.callTool({
            name: 'get_market_screen_performance',
            arguments: { jobId: PERFORMANCE_JOB_ID },
          })
        ).toMatchObject({
          isError: false,
          structuredContent: {
            jobId: PERFORMANCE_JOB_ID,
            policy: { mode: 'forward-paper', horizonSessions: 5 },
            summary: { completed: 1, pending: 1, open: 1, unavailable: 1 },
          },
        });
        expect(
          await client.callTool({
            name: 'refresh_market_screen_performance',
            arguments: { jobId: PERFORMANCE_JOB_ID, limit: 50 },
          })
        ).toMatchObject({
          isError: false,
          structuredContent: { refresh: { status: 'running', selected: 3, processed: 0 } },
        });
        const result = await client.callTool({
          name: 'analyze_stock',
          arguments: { ticker: 'AAPL' },
        });
        expect(result).toMatchObject({
          isError: false,
          structuredContent: { report: { ticker: 'AAPL', status: 'available', valuation: null } },
        });
        expect(JSON.stringify(result)).not.toContain('fixture-secret');
        expect(
          await client.callTool({
            name: 'screen_stocks',
            arguments: { tickers: [' aapl ', 'AAPL'] },
          })
        ).toMatchObject({
          isError: false,
          structuredContent: {
            screen: {
              status: 'available',
              universe: { tickers: ['AAPL'] },
              criteria: { decision: 'BUY', lookbackDays: 730, limit: 20, timeBudgetMs: 45000 },
              coverage: { requested: 1, analyzed: 1, matched: 1 },
              matches: [{ ticker: 'AAPL', decision: 'BUY' }],
            },
          },
        });
        const failedScreen = await client.callTool({
          name: 'screen_stocks',
          arguments: { tickers: ['FAIL'] },
        });
        expect(failedScreen).toMatchObject({ isError: true });
        expect(JSON.stringify(failedScreen)).not.toContain('fixture-secret');
        expect(
          await client.callTool({ name: 'open_stock_dashboard', arguments: { ticker: '^gspc' } })
        ).toMatchObject({
          isError: false,
          structuredContent: {
            ticker: '^GSPC',
            url: 'http://localhost:5100/%5EGSPC',
            opened: true,
            readiness: 'listening',
          },
        });
        expect(
          await client.callTool({ name: 'analyze_stock', arguments: { ticker: 'FAIL' } })
        ).toMatchObject({ isError: true });
        await yahooFailureOnStderr;
      } finally {
        await client.close();
      }
      expect(stderr).toContain('fixture report log on stderr');
      expect(stderr).toContain('fixture saved performance read on stderr');
      expect(stderr).toContain('fixture performance refresh on stderr');
      expect(stderr).toContain('fixture Bun console.write on stderr');
      expect(stderr).toContain('fixture screen log on stderr');
      expect(stderr).toContain('fixture Yahoo logger on stderr');
      expect(stderr).toContain('Failed to fetch historical prices from Yahoo');
      expect(stderr).not.toContain('fixture-secret');
    },
    SPAWN_TEST_TIMEOUT_MS
  );

  test.each(['2024-11-05', '2025-11-25'])(
    'supports local clients using protocol %s with only JSON-RPC on stdout',
    async (protocolVersion) => {
      const child = spawn(process.execPath, [fixturePath], {
        cwd: repositoryRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const lines = createInterface({ input: child.stdout });
      const stdout: JSONRPCMessage[] = [];
      const invalidLines: string[] = [];
      let stderr = '';
      child.stderr.on('data', (data) => {
        stderr += String(data);
      });
      const pending = new Map<number, (message: JSONRPCResponse) => void>();
      lines.on('line', (line) => {
        try {
          const message = deserializeMessage(line);
          stdout.push(message);
          if (
            'id' in message &&
            typeof message.id === 'number' &&
            ('result' in message || 'error' in message)
          ) {
            pending.get(message.id)?.(message);
          }
          // biome-ignore lint/plugin/exception-handling: lines that are not JSON-RPC are collected and the test asserts below that there are none
        } catch {
          invalidLines.push(line);
        }
      });
      function request(id: number, method: string, params?: object): Promise<JSONRPCResponse> {
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error(`Timed out awaiting ${method}`)),
            SPAWN_TEST_TIMEOUT_MS
          );
          pending.set(id, (message) => {
            clearTimeout(timeout);
            pending.delete(id);
            resolve(message);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      }
      try {
        const initialized = await request(1, 'initialize', {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'legacy-client-test', version: '1.0.0' },
        });
        expect(initialized).toMatchObject({
          result: {
            protocolVersion,
            instructions: expect.stringContaining('not success probabilities'),
          },
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
        );
        expect(await request(2, 'tools/list')).toMatchObject({
          result: {
            tools: [
              { name: 'analyze_stock' },
              { name: 'open_stock_dashboard' },
              { name: 'show_stock_dashboard' },
              { name: 'screen_stocks' },
              { name: 'prepare_finviz_screen' },
              { name: 'create_market_screen' },
              { name: 'get_market_screen' },
              { name: 'control_market_screen' },
              { name: 'get_market_screen_performance' },
              { name: 'refresh_market_screen_performance' },
              { name: 'list_market_screens' },
              { name: 'get_daily_report' },
            ],
          },
        });
        const result = await request(3, 'tools/call', {
          name: 'analyze_stock',
          arguments: { ticker: 'aapl' },
        });
        expect(result).toMatchObject({
          result: {
            isError: false,
            structuredContent: { report: { ticker: 'AAPL', status: 'available', valuation: null } },
          },
        });
        expect(JSON.stringify(result)).not.toContain('fixture-secret');
        expect(
          await request(4, 'tools/call', { name: 'analyze_stock', arguments: { ticker: 'FAIL' } })
        ).toMatchObject({ result: { isError: true } });
        expect(
          await request(5, 'tools/call', {
            name: 'open_stock_dashboard',
            arguments: { ticker: '^gspc' },
          })
        ).toMatchObject({
          result: {
            isError: false,
            structuredContent: {
              ticker: '^GSPC',
              url: 'http://localhost:5100/%5EGSPC',
              opened: true,
              readiness: 'listening',
            },
          },
        });
        expect(
          await request(6, 'tools/call', {
            name: 'show_stock_dashboard',
            arguments: { ticker: 'spcx' },
          })
        ).toMatchObject({
          result: {
            isError: false,
            structuredContent: { report: { ticker: 'SPCX' }, chart: { status: 'available' } },
          },
        });
        expect(
          await request(7, 'resources/read', { uri: 'ui://stock-checker/dashboard' })
        ).toMatchObject({
          result: {
            contents: [
              {
                mimeType: 'text/html;profile=mcp-app',
                text: expect.stringContaining('ui/initialize'),
              },
            ],
          },
        });
        expect(
          await request(8, 'tools/call', {
            name: 'screen_stocks',
            arguments: { tickers: ['aapl', 'AAPL'] },
          })
        ).toMatchObject({
          result: {
            isError: false,
            structuredContent: {
              screen: {
                status: 'available',
                universe: { tickers: ['AAPL'] },
                criteria: { decision: 'BUY', lookbackDays: 730 },
                matches: [{ ticker: 'AAPL', decision: 'BUY' }],
              },
            },
          },
        });
        const failedScreen = await request(9, 'tools/call', {
          name: 'screen_stocks',
          arguments: { tickers: ['FAIL'] },
        });
        expect(failedScreen).toMatchObject({ result: { isError: true } });
        expect(JSON.stringify(failedScreen)).not.toContain('fixture-secret');
        expect(
          await request(10, 'tools/call', {
            name: 'get_market_screen_performance',
            arguments: { jobId: PERFORMANCE_JOB_ID },
          })
        ).toMatchObject({
          result: {
            isError: false,
            structuredContent: {
              policy: { mode: 'forward-paper', horizonSessions: 5 },
              summary: { completed: 1, pending: 1 },
            },
          },
        });
        expect(
          await request(11, 'tools/call', {
            name: 'refresh_market_screen_performance',
            arguments: { jobId: PERFORMANCE_JOB_ID, limit: 50 },
          })
        ).toMatchObject({
          result: {
            isError: false,
            structuredContent: { refresh: { status: 'running', selected: 3 } },
          },
        });
        expect(invalidLines).toEqual([]);
        expect(stdout.length).toBeGreaterThanOrEqual(3);
      } finally {
        lines.close();
        child.stdin.end();
        child.kill();
      }
      expect(stderr).toContain('fixture report log on stderr');
      expect(stderr).not.toContain('fixture-secret');
    },
    SPAWN_TEST_TIMEOUT_MS
  );
});
