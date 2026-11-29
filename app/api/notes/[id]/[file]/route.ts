import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { openNotesFile } from "@/lib/library";

export const dynamic = "force-dynamic";

/** One picture or map for a margin note. Names are content hashes, so they never change. */
export async function GET(_request: Request, context: { params: Promise<{ id: string; file: string }> }) {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const { id, file } = await context.params;
  if (!/^[a-f0-9]{12}$/.test(id) || !/^(map-)?[a-f0-9]{16}\.jpg$/.test(file)) {
    return NextResponse.json({ error: "No such picture" }, { status: 404 });
  }
  const stream = await openNotesFile(`notes/${id}/${file}`);
  if (!stream) {
    return NextResponse.json({ error: "No such picture" }, { status: 404 });
  }
  return new NextResponse(stream, {
    headers: { "content-type": "image/jpeg", "cache-control": "private, no-store" },
  });
}
