// A raised Tx monogram, shared by the small badge and the animated metal face.
export const xStockMonogram = "M-70 -51 H40 V-30 H-4 V58 H-27 V-30 H-70 Z M9 -7 H30 L45 12 L59 -7 H80 L55 25 L80 58 H58 L44 39 L30 58 H8 L33 25 Z";

export function Coin({ symbol }: { symbol: string }) {
  return <svg aria-hidden="true" width="42" height="42" viewBox="0 0 40 40">
    <circle cx="20" cy="20" r="20" fill={symbol==="SOL"?"#141d26":symbol==="TSLA"?"#b41d39":"#ec8b20"}/>
    {symbol==="SOL" ? <g>
      <path d="M9 15 13 11H31L27 15Z" fill="#76ebcb"/>
      <path d="M9 18H27L31 22H13Z" fill="#6acdda"/>
      <path d="M9 29 13 25H31L27 29Z" fill="#ae98f1"/>
    </g> : symbol==="TSLA" ? <path d={xStockMonogram} fill="white" transform="translate(19 19.5) scale(.16)"/> : <text fontSize="25" fontWeight="700" x="20" y="28" fill="white" textAnchor="middle" transform="rotate(13,20,20)">₿</text>}
  </svg>;
}
