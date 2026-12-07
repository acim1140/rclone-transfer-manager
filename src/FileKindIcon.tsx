import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, Presentation, AppWindow } from "lucide-react";
export function FileKindIcon({ name, directory, mime = "", size = 19 }: { name: string; directory?: boolean; mime?: string; size?: number }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const matches = (list: string) => list.split(" ").includes(ext);
  const type = mime.toLowerCase();
  const [Icon, color] = directory ? [Folder, "#d99b29"]
    : type.startsWith("video/") || matches("mp4 mov mkv avi webm m4v mpg mpeg mts mxf") ? [FileVideo, "#8b5cf6"]
    : type.startsWith("image/") || matches("jpg jpeg png webp gif heic heif raw dng tiff svg bmp") ? [FileImage, "#16a34a"]
    : type.startsWith("audio/") || matches("mp3 wav aac flac m4a ogg opus") ? [FileAudio, "#db2777"]
    : type === "application/pdf" || matches("pdf") ? [FileText, "#dc2626"]
    : type.includes("spreadsheet") || matches("xls xlsx csv ods") ? [FileSpreadsheet, "#059669"]
    : type.includes("presentation") || matches("ppt pptx odp") ? [Presentation, "#ea580c"]
    : type.includes("document") || matches("doc docx odt txt rtf") ? [FileText, "#2563eb"]
    : matches("zip rar 7z tar gz bz2") ? [FileArchive, "#a16207"]
    : matches("js ts tsx jsx html css json py rs php java cpp c xml") ? [FileCode, "#0891b2"]
    : matches("exe msi apk") ? [AppWindow, "#64748b"] : [File, "currentColor"];
  return <Icon size={size} style={{ color, flexShrink: 0 }} aria-hidden="true" />;
}
