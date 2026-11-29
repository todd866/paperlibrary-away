import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { findBook, openBook } from "@/lib/library";

export const dynamic = "force-dynamic";

/**
 * Stream one EPUB.
 *
 * This is the only path by which book bytes reach a reader, and it is the reason the blob
 * store is private. Everything else in this app could be public without harm; this could not.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const { id } = await context.params;
  const book = await findBook(id);
  if (!book) {
    return NextResponse.json({ error: "No such book" }, { status: 404 });
  }
  const stream = await openBook(book);
  if (!stream) {
    return NextResponse.json({ error: "Book unavailable" }, { status: 502 });
  }
  return new NextResponse(stream, {
    headers: {
      "content-type": "application/epub+zip",
      "content-length": String(book.bytes),
      // The service worker keeps its own copy; nothing here should sit in a shared cache.
      "cache-control": "private, no-store",
    },
  });
}
