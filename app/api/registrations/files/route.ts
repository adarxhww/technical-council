import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: adminProfile, error: adminError } = await supabase
      .from("admin_profiles")
      .select("id, status")
      .eq("id", user.id)
      .maybeSingle();

    if (adminError || !adminProfile || adminProfile.status !== "active") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await request.json().catch(() => ({}));
    const path = typeof body.path === "string" ? body.path : "";
    const downloadName = typeof body.downloadName === "string" ? body.downloadName : undefined;

    if (!path || path.startsWith("/") || path.includes("..")) {
      return NextResponse.json({ error: "Invalid file path" }, { status: 400 });
    }

    const { data, error } = await supabaseAdmin.storage
      .from("registration-files")
      .createSignedUrl(path, 60, downloadName ? { download: downloadName } : body.download === true ? { download: true } : undefined);

    if (error || !data?.signedUrl) {
      return NextResponse.json({ error: error?.message || "Unable to create file link" }, { status: 404 });
    }

    return NextResponse.json({ url: data.signedUrl });
  } catch (error) {
    console.error("Registration file link error:", error);
    return NextResponse.json({ error: "Unable to create file link" }, { status: 500 });
  }
}
