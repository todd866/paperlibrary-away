import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Away",
  description: "The books you are part-way through, readable with no network.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Away", statusBarStyle: "black-translucent" },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: "#12100e",
  width: "device-width",
  initialScale: 1,
  // A reader is not a document you pinch: locking the scale stops a double-tap turning into a zoom.
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover", // so the page can reach under the notch and the home indicator
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
