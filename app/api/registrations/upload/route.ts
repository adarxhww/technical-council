
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";

const MAX_BUCKET_FILE_SIZE = 100 * 1024 * 1024;

// Custom fields have no individual format/size settings in the database.
// These are the default restrictions for custom Upload File fields.
const CUSTOM_FIELD_ALLOWED_FORMATS = [
  "pdf",
  "doc",
  "docx",
  "jpg",
  "jpeg",
  "png",
];

const CUSTOM_FIELD_MAX_SIZE_MB = 5;

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

type FieldScope =
  | "individual"
  | "team"
  | "team_leader"
  | "team_member";

type UploadedFile = {
  name: string;
  path: string;
  size: number;
  type: string;
};

export async function POST(request: Request) {
  const uploaded: UploadedFile[] = [];

  try {
    const formData = await request.formData();

    const pageId = String(formData.get("pageId") || "");
    const uploadType = String(
      formData.get("uploadType") || "event"
    );

    const fieldId = String(formData.get("fieldId") || "");
    const fieldScope = String(
      formData.get("fieldScope") || ""
    ) as FieldScope;

    const files = formData
      .getAll("files")
      .filter((item): item is File => item instanceof File);

    if (!pageId || files.length === 0) {
      return NextResponse.json(
        {
          error:
            "Registration page and at least one file are required.",
        },
        { status: 400 }
      );
    }

    if (uploadType !== "event" && uploadType !== "field") {
      return NextResponse.json(
        { error: "Invalid upload type." },
        { status: 400 }
      );
    }

    if (uploadType === "field" && !fieldId) {
      return NextResponse.json(
        { error: "Registration field is required." },
        { status: 400 }
      );
    }

    if (
      uploadType === "field" &&
      ![
        "individual",
        "team",
        "team_leader",
        "team_member",
      ].includes(fieldScope)
    ) {
      return NextResponse.json(
        { error: "Invalid registration field scope." },
        { status: 400 }
      );
    }

    const supabase = await createClient();

    // Verify that the registration page exists and is published.
    const { data: page, error: pageError } = await supabase
      .from("registration_pages")
      .select(
        `
          id,
          status,
          event_type,
          individual_file_upload_enabled,
          individual_file_upload_formats,
          individual_file_upload_max_size_mb,
          individual_file_upload_multiple,
          team_file_upload_enabled,
          team_file_upload_formats,
          team_file_upload_max_size_mb,
          team_file_upload_multiple
        `
      )
      .eq("id", pageId)
      .eq("status", "published")
      .maybeSingle();

    if (pageError || !page) {
      return NextResponse.json(
        {
          error:
            "Registration page was not found or is not published.",
        },
        { status: 404 }
      );
    }

    let acceptedFormats: string[] = [];
    let maxSizeMb = CUSTOM_FIELD_MAX_SIZE_MB;

    if (uploadType === "field") {
      // A custom upload must reference an actual file field
      // belonging to this registration page and scope.
      const { data: field, error: fieldError } = await supabase
        .from("registration_fields")
        .select("id, field_type, field_scope")
        .eq("id", fieldId)
        .eq("registration_page_id", pageId)
        .eq("field_type", "file")
        .eq("field_scope", fieldScope)
        .maybeSingle();

      if (fieldError || !field) {
        return NextResponse.json(
          {
            error:
              "This upload field is invalid or is not configured for this registration.",
          },
          { status: 403 }
        );
      }

      // Custom fields currently use the default restrictions.
      acceptedFormats = CUSTOM_FIELD_ALLOWED_FORMATS;
      maxSizeMb = CUSTOM_FIELD_MAX_SIZE_MB;
    } else {
      // Event-level upload configuration.
      const individual = page.event_type === "individual";

      const enabled = individual
        ? page.individual_file_upload_enabled
        : page.team_file_upload_enabled;

      const formats = individual
        ? page.individual_file_upload_formats
        : page.team_file_upload_formats;

      maxSizeMb = Number(
        (individual
          ? page.individual_file_upload_max_size_mb
          : page.team_file_upload_max_size_mb) || 5
      );

      const multiple = individual
        ? page.individual_file_upload_multiple
        : page.team_file_upload_multiple;

      if (!enabled) {
        return NextResponse.json(
          {
            error:
              "File uploads are not enabled for this registration.",
          },
          { status: 403 }
        );
      }

      if (!multiple && files.length > 1) {
        return NextResponse.json(
          { error: "Only one file is allowed." },
          { status: 400 }
        );
      }

      acceptedFormats = Array.isArray(formats)
        ? formats
            .filter(
              (value): value is string =>
                typeof value === "string"
            )
            .map((value) => value.toLowerCase().replace(/^\./, ""))
        : [];
    }

    if (acceptedFormats.length === 0) {
      return NextResponse.json(
        { error: "No file formats are configured." },
        { status: 400 }
      );
    }

    // Validate every file before uploading any of them.
    for (const file of files) {
      if (!file.name || file.size <= 0) {
        return NextResponse.json(
          { error: "Please select a valid, non-empty file." },
          { status: 400 }
        );
      }

      const extension =
        file.name.split(".").pop()?.toLowerCase() || "";

      if (!acceptedFormats.includes(extension)) {
        return NextResponse.json(
          {
            error: `.${extension || "unknown"} files are not accepted.`,
          },
          { status: 400 }
        );
      }

      if (
        file.size > maxSizeMb * 1024 * 1024 ||
        file.size > MAX_BUCKET_FILE_SIZE
      ) {
        return NextResponse.json(
          {
            error: `${file.name} exceeds the allowed file size of ${maxSizeMb} MB.`,
          },
          { status: 400 }
        );
      }
    }

    // Upload files to Supabase Storage.
    for (const file of files) {
      const extension =
        file.name.split(".").pop()?.toLowerCase() || "";

      const safeName = file.name.replace(
        /[^a-zA-Z0-9._-]/g,
        "_"
      );

      const path = `${pageId}/${crypto.randomUUID()}-${safeName}`;

      const bytes = Buffer.from(await file.arrayBuffer());

      const contentType =
        MIME_TYPES[extension] || "application/octet-stream";

      const { error: uploadError } = await supabaseAdmin.storage
        .from("registration-files")
        .upload(path, bytes, {
          upsert: false,
          contentType,
        });

      if (uploadError) {
        if (uploaded.length > 0) {
          await supabaseAdmin.storage
            .from("registration-files")
            .remove(uploaded.map((item) => item.path));
        }

        return NextResponse.json(
          { error: uploadError.message },
          { status: 500 }
        );
      }

      uploaded.push({
        name: file.name,
        path,
        size: file.size,
        type: contentType,
      });
    }

    return NextResponse.json({ files: uploaded });
  } catch (error) {
    console.error("Registration upload error:", error);

    // Clean up partially uploaded files if an unexpected error occurs.
    if (uploaded.length > 0) {
      await supabaseAdmin.storage
        .from("registration-files")
        .remove(uploaded.map((item) => item.path));
    }

    return NextResponse.json(
      { error: "Unable to upload registration files." },
      { status: 500 }
    );
  }
}
