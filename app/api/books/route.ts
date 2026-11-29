import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { readManifest, readNotesIndex, readPositions } from "@/lib/library";

export const dynamic = "force-dynamic";

/** The shelf: what is on the phone, and where the reader is in each. */
export async function GET() {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const [books, positions, notes] = await Promise.all([
    readManifest(),
    readPositions(),
    // Notes are an extra; a store hiccup reading them must not take the shelf down.
    readNotesIndex().catch(() => ({} as Record<string, string>)),
  ]);
  return NextResponse.json({
    books: books.map((book) => ({
      id: book.id,
      title: book.title,
      author: book.author,
      bytes: book.bytes,
      contentVersion: book.contentVersion ?? null,
      locator: positions[book.id] ?? null,
      notesVersion: notes[book.id] ?? null,
    })),
  });
}
