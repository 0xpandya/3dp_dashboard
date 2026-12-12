import { describe, expect, it } from "vitest";
import { fileTitle, parseDuration, parseGcodeHeader, storageName, uploadExt, uploadKind } from "./printfile";

describe("upload kinds", () => {
  it("sorts sliced from unsliced files", () => {
    expect(uploadKind("part.gcode")).toBe("sliced");
    expect(uploadKind("Part.GCODE.3MF")).toBe("sliced");
    expect(uploadKind("project.3mf")).toBe("model");
    expect(uploadKind("robot.stl")).toBe("model");
    expect(uploadKind("bracket.STEP")).toBe("model");
    expect(uploadKind("virus.exe")).toBeNull();
    expect(uploadKind("notes.gcode.txt")).toBeNull();
  });
  it("keeps the double extension", () => {
    expect(uploadExt("a.b.gcode.3mf")).toBe(".gcode.3mf");
    expect(uploadExt("a.STL")).toBe(".stl");
  });
  it("makes storage-safe names that the SQL path check accepts", () => {
    const n = storageName("Mein Teil (v2) ✨.gcode.3mf", "k3j9");
    expect(n).toBe("k3j9-Mein-Teil-v2.gcode.3mf");
    expect(n).toMatch(/^[A-Za-z0-9._-]{1,160}$/);
    expect(storageName("....stl", "x")).toBe("x-file.stl");
  });
  it("titles", () => {
    expect(fileTitle("robot_arm-v2.stl")).toBe("Robot arm v2");
  });
});

describe("G-code header", () => {
  it("reads Bambu Studio headers", () => {
    const g = `; HEADER_BLOCK_START
; BambuStudio 02.01.00.59
; model printing time: 41m 7s; total estimated time: 47m 32s
; total layer number: 120
; total filament length [mm] : 2345.67
; total filament weight [g] : 7.12
; HEADER_BLOCK_END
G28
; printer_model = Bambu Lab A1 mini
; filament_colour = #ddc8f2;#000000
; filament_type = PLA;PETG
`;
    expect(parseGcodeHeader(g)).toEqual({ print_seconds: 47 * 60 + 32, filament_grams: 7.12, printer_model: "A1 mini",
      filament_type: "PLA", filament_color: "#DDC8F2" });
  });
  it("reads OrcaSlicer footers", () => {
    const g = `G1 X1\n; filament used [g] = 3.50, 1.25\n; estimated printing time (normal mode) = 1h 2m 3s\n; printer_model = Bambu Lab P1S\n`;
    expect(parseGcodeHeader(g)).toMatchObject({ print_seconds: 3723, filament_grams: 4.75, printer_model: "P1S" });
  });
  it("tells A1 from A1 mini", () => {
    expect(parseGcodeHeader("; printer_model = Bambu Lab A1\n").printer_model).toBe("A1");
  });
  it("returns nulls when nothing is there", () => {
    expect(parseGcodeHeader("G28\nG1 X0\n")).toEqual({ print_seconds: null, filament_grams: null, printer_model: null, filament_type: null, filament_color: null });
    expect(parseDuration("1d 1s")).toBe(86401);
  });
});
