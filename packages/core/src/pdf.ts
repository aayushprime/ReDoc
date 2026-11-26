import { extractText, getDocumentProxy } from "unpdf";

export const PARSER_VERSION = "unpdf@2.2.3/merged-pages";

export class PdfParseError extends Error {
  override name = "PdfParseError";
}

/** Magic-byte check; cheap rejection of non-PDF uploads before we store anything. */
export function looksLikePdf(buf: Uint8Array): boolean {
  return buf.length >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d; // "%PDF-"
}

/**
 * Parse a PDF into plain text. Pages are joined with "\n\n".
 * The result is stored per version so evidence validation and the review UI for
 * version N always use exactly the text that version N was extracted from.
 */
export async function parsePdfText(buf: Uint8Array): Promise<{ text: string; pages: number }> {
  if (!looksLikePdf(buf)) throw new PdfParseError("file is not a PDF");
  try {
    // pdf.js may detach the buffer it is given; pass a copy.
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text, totalPages } = await extractText(pdf, { mergePages: false });
    const joined = text.join("\n\n").trim();
    if (joined.length === 0) throw new PdfParseError("PDF has no extractable text (scanned image? OCR is not supported)");
    return { text: joined, pages: totalPages };
  } catch (err) {
    if (err instanceof PdfParseError) throw err;
    throw new PdfParseError(`could not parse PDF: ${(err as Error).message}`);
  }
}
