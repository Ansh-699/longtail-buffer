import type { Metadata } from "next";

import { AppProviders } from "@/components/app-providers.tsx";
import "./globals.css";

export const metadata: Metadata = {
  title: "Buffer",
  description: "Buy SOL or bitcoin and the first 10% of any fall is not yours for 30 days. The upside is capped instead of charging a fee.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
