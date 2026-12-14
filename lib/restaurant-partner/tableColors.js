export const TABLE_COLORS = [
  { value: null, label: "Default", hex: "#FFFFFF" },
  { value: "#F5EBDD", label: "Sand", hex: "#F5EBDD" },
  { value: "#E6D2B5", label: "Oak", hex: "#E6D2B5" },
  { value: "#FFE7D6", label: "Peach", hex: "#FFE7D6" },
  { value: "#FDF0C4", label: "Butter", hex: "#FDF0C4" },
  { value: "#FCE4EC", label: "Rose", hex: "#FCE4EC" },
  { value: "#EDE7FB", label: "Lilac", hex: "#EDE7FB" },
  { value: "#E0F0FC", label: "Sky", hex: "#E0F0FC" },
];

export function tableColor(value) {
  const v = String(value || "").toUpperCase();
  return TABLE_COLORS.some((c) => c.value === v) ? v : null;
}
