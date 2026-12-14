export function Coin({ symbol }: { symbol: string }) {
  return <svg aria-hidden="true" width="42" height="42" viewBox="0 0 40 40">
    <circle cx="20" cy="20" r="20" fill={symbol==="SOL"?"#141d26":"#ec8b20"}/>
    {symbol==="SOL" ? <g>
      <path d="M9 15 13 11H31L27 15Z" fill="#76ebcb"/>
      <path d="M9 18H27L31 22H13Z" fill="#6acdda"/>
      <path d="M9 29 13 25H31L27 29Z" fill="#ae98f1"/>
    </g> : <text fontSize="25" fontWeight="700" x="20" y="28" fill="white" textAnchor="middle" transform="rotate(13,20,20)">₿</text>}
  </svg>;
}
