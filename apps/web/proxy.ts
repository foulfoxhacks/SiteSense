import { NextResponse, type NextRequest } from "next/server";

/** Exposes the request path to server components (used for return-to links). */
export function proxy(req: NextRequest) {
  const h = new Headers(req.headers);
  h.set("x-pathname", req.nextUrl.pathname);
  return NextResponse.next({ request: { headers: h } });
}

export const config = { matcher: ["/app/:path*"] };
