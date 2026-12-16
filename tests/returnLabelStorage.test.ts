import { beforeEach, describe, expect, it, vi } from "vitest";
import { vid } from "./support/verified";

// Correos hands the label PDF over exactly once, in the <Fichero> of the
// PreRegistro response, and there is no way to ask for it again. We used to
// keep only the tracking string, so "re-send the label" meant registering a
// SECOND physical parcel — uncancellable, separately charged, and it desyncs
// the warehouse, because an Amphora EXTERNAL return pins its carrier_number at
// approval and refuses a new one.
//
// The August 2026 outage made that concrete: five real Correos registrations
// for two customers, and both now hold a tracking number Algete is not
// expecting. Storing the PDF makes a re-send free.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const ORDER = {
  id: "13225675260230",
  orderNumber: "#311199",
  email: "customer@example.com",
  shippingName: "Adria Costa Perez",
  shippingAddress1: "Carrer del Tiller 12",
  shippingZip: "07011",
  shippingCity: "Palma",
  shippingProvince: "Balears",
  shippingCountry: "Spain",
  shippingPhone: "600000000",
  locale: "es",
  products: [{ variant_id: "1", quantity: 1, action: "DEVOLUCIÓN" }],
};

const TRACKING = "PQAZXT9800005460128110J";
const PDF = "JVBERi0xLjQK";

const CORREOS_OK = `<Resultado>0</Resultado><CodEnvio>${TRACKING}</CodEnvio><Fichero>${PDF}</Fichero>`;

const behaviour = { correos: CORREOS_OK, emailFails: false };
const posted: any[] = [];
let storedLabel: any = null;
const REG = "7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a";
const labelReads: string[][] = [];

vi.mock("@/db/queries", () => ({
  getOrderById: async () => ORDER,
  getOrderByIdFresh: async () => ORDER,
  // F4-2 §4: the label is the newest one stored for that registration of the order.
  latestRegistrationLabel: async (orderId: string, registrationId: string) => {
    labelReads.push([orderId, registrationId]);
    return storedLabel;
  },
}));

// D11-A: the parcel's own stored language (parcel_registrations.email_locale).
const parcel = vi.hoisted(() => ({ locale: "es" as string | null }));
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = { update: () => chain, set: () => chain, where: () => Promise.resolve() };
  return {
    default: chain,
    readQuery: async () => ({ rows: parcel.locale ? [{ email_locale: parcel.locale }] : [] }),
  };
})()));

vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));

vi.mock("axios", () => ({
  default: {
    post: async (url: string, body: any) => {
      if (String(url).includes("postmarkapp.com")) {
        posted.push(body);
        if (behaviour.emailFails) throw new Error("postmark 503");
        return { status: 200 };
      }
      return { status: 200, data: behaviour.correos };
    },
  },
}));

const load = () => import("@/lib/server/shipping");

beforeEach(() => {
  behaviour.correos = CORREOS_OK;
  behaviour.emailFails = false;
  labelReads.length = 0;
  posted.length = 0;
  storedLabel = null;
  parcel.locale = "es";
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
  process.env.USERNAME_CORREOS = "user";
  process.env.PASSWORD_CORREOS = "pass";
  process.env.CODIGO_ETIQUETADOR_CORREOS = "AZXT";
});

// Storing the PDF at registration is the lifecycle's correos_label effect now
// (tests/lifecycleProviders.test.ts, "the label is filed under the shipment").

describe("re-sending a stored label", () => {
  it("emails the stored PDF without touching Correos", async () => {
    storedLabel = { trackingNumber: TRACKING, pdfBase64: PDF };
    const { resendReturnLabel } = await load();

    await expect(resendReturnLabel(vid(ORDER.id), REG)).resolves.toBe(200);

    expect(labelReads).toEqual([[ORDER.id, REG]]);
    expect(posted).toHaveLength(1);
    const attachment = posted[0].Attachments.find(
      (a: any) => a.Name === "Return_label.pdf"
    );
    expect(attachment.Content).toBe(PDF);
  });

  it("D11-A: is written in the PARCEL's stored language, not the order's", async () => {
    const { buildCorreosEmail } = await import("@/lib/emails");
    storedLabel = { trackingNumber: TRACKING, pdfBase64: PDF };
    parcel.locale = "en"; // the order says "es" (ORDER.locale): the parcel's decision wins
    const { resendReturnLabel } = await load();

    await expect(resendReturnLabel(vid(ORDER.id), REG)).resolves.toBe(200);
    expect(posted[0].Subject).toBe(buildCorreosEmail("Adria", "en", null).Subject);
    expect(posted[0].Subject).not.toBe(buildCorreosEmail("Adria", "es", null).Subject);
  });

  it("D11-A: a parcel that is not the order's sends nothing", async () => {
    storedLabel = { trackingNumber: TRACKING, pdfBase64: PDF };
    parcel.locale = null;
    const { resendReturnLabel } = await load();

    await expect(resendReturnLabel(vid(ORDER.id), REG)).resolves.toBe(404);
    expect(posted).toHaveLength(0);
  });

  it("refuses rather than silently registering a new parcel when we hold no PDF", async () => {
    storedLabel = null;
    const { resendReturnLabel } = await load();

    // 409, not 200 and not a fresh registration — re-registering costs a real
    // uncancellable shipment and must be a deliberate choice.
    await expect(resendReturnLabel(vid(ORDER.id), REG)).resolves.toBe(409);
    expect(posted).toHaveLength(0);
  });

  it("reports a failed re-send instead of claiming success", async () => {
    storedLabel = { trackingNumber: TRACKING, pdfBase64: PDF };
    behaviour.emailFails = true;
    const { resendReturnLabel } = await load();

    await expect(resendReturnLabel(vid(ORDER.id), REG)).resolves.not.toBe(200);
  });
});

describe("extractLabelPdf", () => {
  // Pure, and deliberately NOT exported from the "use server" module — every
  // export there must be async or the Next build fails, which neither tsc nor
  // vitest will tell you.
  it("pulls the PDF out of a real response shape", async () => {
    const { extractLabelPdf } = await import("@/lib/correosLabel");
    expect(extractLabelPdf(CORREOS_OK)).toBe(PDF);
  });

  it("returns null when the response carries no label", async () => {
    const { extractLabelPdf } = await import("@/lib/correosLabel");
    expect(extractLabelPdf(`<Resultado>0</Resultado><CodEnvio>${TRACKING}</CodEnvio>`)).toBeNull();
  });
});
