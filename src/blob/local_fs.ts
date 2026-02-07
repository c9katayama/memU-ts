import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class LocalFS {
  private readonly base: string;

  constructor(baseDir: string) {
    this.base = baseDir;
    void fs.mkdir(this.base, { recursive: true });
  }

  private getFilenameFromUrl(url: string, modality: string): string {
    try {
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      let filename = path.basename(pathname);

      if (!filename || !filename.includes(".") || filename.endsWith(".php")) {
        const params = parsed.searchParams;
        if (params.has("type")) {
          const ext = params.get("type") ?? "bin";
          const id = params.get("id");
          filename = id ? `audio_${id}.${ext}` : `resource.${ext}`;
        } else {
          const extMap: Record<string, string> = {
            audio: "mp3",
            video: "mp4",
            image: "jpg",
            document: "txt"
          };
          const ext = extMap[modality] ?? "bin";
          filename = `resource.${ext}`;
        }
      }
      return filename.split("?")[0];
    } catch {
      return `resource.${modality || "bin"}`;
    }
  }

  async fetch(url: string, modality: string): Promise<[string, string | null]> {
    const localPath = await this.tryLocalPath(url);
    if (localPath) {
      const dst = path.join(this.base, path.basename(localPath));
      if (path.resolve(localPath) !== path.resolve(dst)) {
        await fs.copyFile(localPath, dst);
      }
      let text: string | null = null;
      if (["conversation", "text", "document"].includes(modality)) {
        text = await fs.readFile(dst, "utf-8");
      }
      return [dst, text];
    }

    const filename = this.getFilenameFromUrl(url, modality);
    const dst = path.join(this.base, filename);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      await fs.writeFile(dst, buffer);
      let text: string | null = null;
      if (["conversation", "text", "document"].includes(modality)) {
        text = new TextDecoder().decode(buffer);
      }
      return [dst, text];
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async tryLocalPath(input: string): Promise<string | null> {
    try {
      if (input.startsWith("file://")) {
        const local = fileURLToPath(input);
        await fs.access(local);
        return local;
      }
      if (input.startsWith("http://") || input.startsWith("https://")) {
        return null;
      }
      await fs.access(input);
      return input;
    } catch {
      return null;
    }
  }
}
