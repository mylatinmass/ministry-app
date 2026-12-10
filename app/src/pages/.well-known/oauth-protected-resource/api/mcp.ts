import type { APIRoute } from "astro"
import { mcpMetadata } from "../../../../server/mcp"

export const prerender = false
export const GET: APIRoute = () => mcpMetadata("resource")
