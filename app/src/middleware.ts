import { defineMiddleware } from "astro:middleware"
import { tokenPath } from "./server/mcp/protocol"

const safeMethods = ["GET", "HEAD", "OPTIONS"]
const formContentTypes = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url, isPrerendered } = context
  const pathname = url.pathname
  const contentType = request.headers.get("content-type")?.toLowerCase()
  const couldBeBrowserForm = contentType === undefined || formContentTypes.some(type => contentType.includes(type))
  // Token exchange uses registered clients and PKCE or refresh tokens, never browser session cookies.
  const tokenExchange = pathname === tokenPath && request.method === "POST"
  if (!isPrerendered && !tokenExchange && !safeMethods.includes(request.method) &&
      couldBeBrowserForm && request.headers.get("origin") !== url.origin) {
    return new Response(`Cross-site ${request.method} form submissions are forbidden`, { status: 403 })
  }

  const response = await next()
  if (
    pathname.startsWith("/api/") ||
    pathname === "/service-worker.js" ||
    pathname === "/manifest.webmanifest" ||
    !pathname.startsWith("/_astro/")
  ) {
    response.headers.set("Cache-Control", "private, no-store, max-age=0")
  }

  if (pathname === "/service-worker.js") {
    response.headers.set("Service-Worker-Allowed", "/")
  }

  return response
})
