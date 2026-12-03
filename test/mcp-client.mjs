// Smoke test: start Foreman as an MCP server over stdio, list its tools, call a specialist.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const transport = new StdioClientTransport({ command: process.execPath, args: ["src/mcp.ts"], env: { ...process.env } });
const client = new Client({ name: "amber-smoke-test", version: "1.0" });
await client.connect(transport);
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));
const r = await client.callTool({ name: "specialist_schedule_impact", arguments: { changes: [{ submittal_id: "SUB-007", new_date: "2027-02-05", basis: "test" }] } });
const v = r.structuredContent;
console.log("SUB-007 risk:", v.result.items[0].risk, "|", v.result.items[0].explanation, "| confidence", v.confidence);
const j = await client.callTool({ name: "list_jobs", arguments: {} });
console.log("list_jobs ok:", !!j.structuredContent);
await client.close();
