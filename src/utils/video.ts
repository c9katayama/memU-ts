import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

export class VideoFrameExtractor {
  static FFMPEG_BINARIES = new Set(["ffmpeg", "ffprobe"]);

  static isFfmpegAvailable(): boolean {
    try {
      const result = spawnSync("ffmpeg", ["-version"], { encoding: "utf-8" });
      return result.status === 0;
    } catch {
      return false;
    }
  }

  static async extractMiddleFrame(videoPath: string, outputPath?: string): Promise<string> {
    if (!VideoFrameExtractor.isFfmpegAvailable()) {
      throw new Error("ffmpeg is not available. Please install ffmpeg to process videos.");
    }
    const safeVideoPath = await VideoFrameExtractor.resolveExistingPath(videoPath, "Video file");
    const output = outputPath ?? path.join(os.tmpdir(), `frame_${Date.now()}.jpg`);
    const safeOutputPath = await VideoFrameExtractor.resolveOutputPath(output);

    const durationCmd = [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      safeVideoPath
    ];
    const durationResult = spawnSync("ffprobe", durationCmd, { encoding: "utf-8" });
    if (durationResult.status !== 0) {
      throw new Error(`ffprobe failed: ${durationResult.stderr ?? ""}`);
    }
    const duration = parseFloat(String(durationResult.stdout).trim());
    const middleTime = duration / 2;

    const extractCmd = [
      "-ss",
      String(middleTime),
      "-i",
      safeVideoPath,
      "-vframes",
      "1",
      "-q:v",
      "2",
      "-y",
      safeOutputPath
    ];
    const extractResult = spawnSync("ffmpeg", extractCmd, { encoding: "utf-8" });
    if (extractResult.status !== 0) {
      throw new Error(`ffmpeg failed: ${extractResult.stderr ?? ""}`);
    }
    await fs.access(safeOutputPath);
    return safeOutputPath;
  }

  static async extractMultipleFrames(videoPath: string, numFrames = 3, outputDir?: string): Promise<string[]> {
    if (!VideoFrameExtractor.isFfmpegAvailable()) {
      throw new Error("ffmpeg is not available. Please install ffmpeg to process videos.");
    }
    const safeVideoPath = await VideoFrameExtractor.resolveExistingPath(videoPath, "Video file");
    const dir = outputDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "frames_")));
    const safeOutputDir = await VideoFrameExtractor.ensureSafeDir(dir);

    const durationCmd = [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      safeVideoPath
    ];
    const durationResult = spawnSync("ffprobe", durationCmd, { encoding: "utf-8" });
    if (durationResult.status !== 0) {
      throw new Error(`ffprobe failed: ${durationResult.stderr ?? ""}`);
    }
    const duration = parseFloat(String(durationResult.stdout).trim());
    const timestamps = Array.from({ length: numFrames }, (_, i) => (duration * (i + 1)) / (numFrames + 1));

    const framePaths: string[] = [];
    for (let idx = 0; idx < timestamps.length; idx += 1) {
      const timestamp = timestamps[idx];
      const outputPath = path.join(safeOutputDir, `frame_${String(idx).padStart(3, "0")}.jpg`);
      const extractCmd = [
        "-ss",
        String(timestamp),
        "-i",
        safeVideoPath,
        "-vframes",
        "1",
        "-q:v",
        "2",
        "-y",
        outputPath
      ];
      const extractResult = spawnSync("ffmpeg", extractCmd, { encoding: "utf-8" });
      if (extractResult.status !== 0) {
        throw new Error(`ffmpeg failed: ${extractResult.stderr ?? ""}`);
      }
      framePaths.push(outputPath);
    }
    return framePaths;
  }

  private static async resolveExistingPath(target: string, description: string): Promise<string> {
    const resolved = path.resolve(target);
    try {
      await fs.access(resolved);
      return resolved;
    } catch {
      throw new Error(`${description} not found: ${target}`);
    }
  }

  private static async resolveOutputPath(target: string): Promise<string> {
    const resolved = path.resolve(target);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    return resolved;
  }

  private static async ensureSafeDir(dir: string): Promise<string> {
    const resolved = path.resolve(dir);
    await fs.mkdir(resolved, { recursive: true });
    return resolved;
  }
}
