import { describe, expect, it } from "vitest";
import { validateCreate, type CreateForm } from "./validate";

const NOW = Date.UTC(2026, 11, 11, 12, 0);
const PAYEE = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
const ok: CreateForm = { payee: PAYEE, amount: "100", startMode: "now", startAt: "", duration: "2", unit: "days" };

describe("validateCreate", () => {
  it("turns a valid form into the create input", () => {
    expect(validateCreate(ok, NOW, 500_000_000n)).toEqual({
      errors: {},
      value: { payeeAddress: PAYEE, total: 100_000_000n, start: NOW, end: NOW + 2 * 86_400_000 },
    });
  });

  it("explains every bad payee", () => {
    const err = (payee: string) => validateCreate({ ...ok, payee }, NOW, null).errors.payee;
    expect(err("")).toMatch(/Enter/);
    expect(err("addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp")).toMatch(/mainnet/);
    expect(err("stake_test1upj3a8tph0kaa6cdtuz0rghxpg3864lk3crrr0jr0ug2fnqnnxq89")).toMatch(/stake/);
    expect(err("hello")).toMatch(/addr_test1/);
    expect(err(PAYEE.slice(0, -1) + "q")).toMatch(/not valid/);
    // The 12 Dec validator refuses script payee addresses (the stream address itself is one).
    expect(err("addr_test1wq2vc4qgd5w9rskemk88fw98te5gwrrr7tc8wajxtuy8facfqkkzh")).toMatch(/script address/);
  });

  it("checks the amount against format, minimum and balance", () => {
    const err = (amount: string, balance: bigint | null = null) => validateCreate({ ...ok, amount }, NOW, balance).errors.amount;
    expect(err("")).toMatch(/Enter/);
    expect(err("1.1234567")).toMatch(/6 decimals/);
    expect(err("0.5")).toMatch(/at least 1 ADA/);
    expect(err("100", 101_000_000n)).toMatch(/holds 101.00 ADA/);
    expect(err("100", 104_000_000n)).toBeUndefined();
  });

  it("checks start and duration", () => {
    const at = (startAt: string) => validateCreate({ ...ok, startMode: "at", startAt }, NOW, null).errors.startAt;
    expect(at("")).toMatch(/Pick/);
    expect(at("2020-01-01T00:00")).toMatch(/past/);
    expect(at("2030-01-01T00:00")).toBeUndefined();
    const dur = (duration: string, unit: CreateForm["unit"] = "minutes") => validateCreate({ ...ok, duration, unit }, NOW, null).errors.duration;
    expect(dur("0")).toMatch(/greater than zero/);
    expect(dur("0.5")).toMatch(/at least 1 minute/);
    expect(dur("600", "weeks")).toMatch(/at most 10 years/);
    expect(dur("1")).toBeUndefined();
  });
});
