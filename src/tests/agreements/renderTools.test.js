// Rendering doesn't shell out to unzip/zip (Windows has neither) and finds
// LibreOffice where Windows installs it.
const fs = require("fs");
const AdmZip = require("adm-zip");
const {
  fillDocx,
  libreOfficeCommand,
  selectTemplate,
} = require("../../../src/services/agreementGenerator.service");

describe("fillDocx", () => {
  it.each(["Monthly", "Biannually", "Annually"])(
    "fills document.xml in the %s template and keeps every other part as it was",
    (frequency) => {
      const template = fs.readFileSync(selectTemplate(frequency));
      const before = new AdmZip(template, { noSort: true });
      const xml = before.getEntry("word/document.xml").getData().toString("utf8");
      const placeholder = xml.match(/\{\{\w+\}\}/)?.[0] ?? "___";

      const filled = new AdmZip(fillDocx(template, { [placeholder]: "FILLED-VALUE" }), { noSort: true });

      const after = filled.getEntry("word/document.xml").getData().toString("utf8");
      expect(after).toContain("FILLED-VALUE");
      expect(after).not.toContain(placeholder);
      expect(filled.getEntries().map((e) => e.entryName)).toEqual(before.getEntries().map((e) => e.entryName));
      for (const entry of before.getEntries()) {
        if (entry.entryName === "word/document.xml" || entry.isDirectory) continue;
        expect(filled.getEntry(entry.entryName).getData().equals(entry.getData())).toBe(true);
      }
    },
  );

  it("refuses a file that isn't a Word document", () => {
    const zip = new AdmZip();
    zip.addFile("readme.txt", Buffer.from("hello"));
    expect(() => fillDocx(zip.toBuffer(), {})).toThrow("Agreement template has no word/document.xml");
  });
});

describe("libreOfficeCommand", () => {
  const none = () => false;

  it("uses LIBREOFFICE_PATH when set", () => {
    expect(
      libreOfficeCommand({ env: { LIBREOFFICE_PATH: "/opt/lo/soffice" }, platform: "win32", exists: () => true }),
    ).toBe("/opt/lo/soffice");
  });

  it("finds a standard Windows install", () => {
    const x86 = "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe";
    expect(libreOfficeCommand({ env: {}, platform: "win32", exists: (p) => p === x86 })).toBe(x86);
  });

  it("falls back to libreoffice on the PATH", () => {
    expect(libreOfficeCommand({ env: {}, platform: "win32", exists: none })).toBe("libreoffice");
    expect(libreOfficeCommand({ env: {}, platform: "linux", exists: () => true })).toBe("libreoffice");
  });
});
