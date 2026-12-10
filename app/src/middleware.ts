import { defineMiddleware } from "astro:middleware"
import { tokenPath } from "./server/mcp/protocol"

const safeMethods = ["GET", "HEAD", "OPTIONS"]
const formContentTypes = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]
// These POST endpoints authenticate the calling service without browser session cookies.
const servicePostPaths = [tokenPath, "/api/reminders/process"]

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url, isPrerendered } = context
  const pathname = url.pathname
  const contentType = request.headers.get("content-type")?.toLowerCase()
  const couldBeBrowserForm = contentType === undefined || formContentTypes.some(type => contentType.includes(type))
  const servicePost = request.method === "POST" && servicePostPaths.includes(pathname)
  if (!isPrerendered && !servicePost && !safeMethods.includes(request.method) &&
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
