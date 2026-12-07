import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export interface StdioBridgeOptions {
  daemonUrl: string;
  authToken?: string;
}

export async function startStdioBridge(options: StdioBridgeOptions): Promise<void> {
  const headers: Record<string, string> = {};
  if (options.authToken) {
    headers.Authorization = `Bearer ${options.authToken}`;
  }

  const upstreamTransport = new StreamableHTTPClientTransport(new URL(options.daemonUrl), {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
  });

  const upstreamClient = new Client(
    { name: "gemini-use-bridge", version: "0.3.0" },
    { capabilities: {} }
  );
  await upstreamClient.connect(upstreamTransport);

  const localServer = new Server(
    { name: "gemini-use-bridge", version: "0.3.0" },
    { capabilities: { tools: {} } }
  );

  localServer.setRequestHandler(ListToolsRequestSchema, async () => {
    return upstreamClient.listTools();
  });

  localServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const progressToken = extra?._meta?.progressToken;
    const result = await upstreamClient.callTool(
      {
        name: request.params.name,
        arguments: request.params.arguments,
      },
      undefined,
      progressToken !== undefined && typeof extra?.sendNotification === "function"
        ? {
            onprogress: (progress) => {
              void extra
                .sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: progress.progress,
                    ...(progress.total !== undefined ? { total: progress.total } : {}),
                    ...(progress.message !== undefined ? { message: progress.message } : {}),
                  },
                })
                .catch(() => {});
            },
          }
        : undefined
    );
    return result;
  });

  const stdioTransport = new StdioServerTransport();
  await localServer.connect(stdioTransport);

  process.stdin.once("end", () => {
    void upstreamClient
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  });

  console.error(`[gemini-use-bridge] connected to daemon at ${options.daemonUrl}`);
}
