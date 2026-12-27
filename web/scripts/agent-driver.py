"""Runs the MCP server's gateway client for a browser smoke: one JSON command
per line on stdin, one JSON reply per line on stdout."""
import asyncio
import json
import sys

from proxion_messenger_core import mcp_server
from proxion_messenger_core.gateway_client import GatewayClient


async def main(url: str) -> None:
    agent = mcp_server._load_agent()
    client = GatewayClient(url, agent, display_name="Agent", rooms=mcp_server._agent_rooms(agent))
    await client.connect()
    sys.stdin.reconfigure(encoding='utf-8')  # Node writes UTF-8, whatever the console uses
    loop = asyncio.get_running_loop()
    while line := await loop.run_in_executor(None, sys.stdin.readline):
        request = json.loads(line)
        try:
            reply = {"ok": await getattr(client, request["call"])(*request.get("args", []))}
        except Exception as exc:
            reply = {"error": str(exc)}
        print(json.dumps(reply), flush=True)
    await client.close()


asyncio.run(main(sys.argv[1]))
