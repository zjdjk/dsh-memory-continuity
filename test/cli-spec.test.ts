import { describe, expect, it } from "vitest";
import { validatePackageSpec } from "../src/cli/index.ts";

describe("CLI package source validation", () => {
  it("accepts local file sources with spaces and non-ASCII paths", () => {
    expect(validatePackageSpec("file:C:\\Users\\Alice\\My Project\\pkg.tgz"))
      .toBe("file:C:\\Users\\Alice\\My Project\\pkg.tgz");
    expect(validatePackageSpec("file:/tmp/用户 目录/pkg.tgz"))
      .toBe("file:/tmp/用户 目录/pkg.tgz");
  });

  it("keeps npm and GitHub specs restricted to safe characters", () => {
    expect(validatePackageSpec("dsh-memory-continuity@1.0.0-beta.1"))
      .toBe("dsh-memory-continuity@1.0.0-beta.1");
    expect(validatePackageSpec("github:zjdjk/dsh-memory-continuity#v1.0.0-beta.1"))
      .toBe("github:zjdjk/dsh-memory-continuity#v1.0.0-beta.1");
    expect(() => validatePackageSpec("dsh-memory-continuity --force")).toThrow("不支持的字符");
  });

  it("rejects empty sources and control characters", () => {
    expect(() => validatePackageSpec("")).toThrow("为空");
    expect(() => validatePackageSpec("file:bad\npath")).toThrow("控制字符");
    expect(() => validatePackageSpec("file:")).toThrow("缺少路径");
  });
});
