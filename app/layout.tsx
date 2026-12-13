import localFont from "next/font/local";
import type { Metadata } from "next";

import { AppProviders } from "@/components/app-providers.tsx";
import "./globals.css";

const manrope = localFont({ src: "./fonts/manrope.woff2", weight: "200 800", display: "swap" });

export const metadata: Metadata = {
  title: "Buffer",
  description: "Explore cash-settled buffers on SOL and bitcoin, or try Tesla xStock in practice mode. Gains are capped and losses beyond the buffer are yours.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className={manrope.className}>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
