import pro from "@/assets/shortlist/pro-controller.webp"
import gray from "@/assets/shortlist/joy-con-gray.webp"
import mcChicken from "@/assets/shortlist/mcchicken.webp"
import filet from "@/assets/shortlist/filet-o-fish.webp"
import quarter from "@/assets/shortlist/quarter-pounder-cheese.webp"
import type { Shortlist } from "@/work/model"

const products = [
  { src: pro, credit: "Evan-Amos · 2017", file: "Nintendo-Switch-Pro-Controller-FL.jpg",
    pages: ["https://www.amazon.ca/dp/B01NAWKYZ0", "https://www.nintendo.com/us/store/products/pro-controller/", "https://www.nintendo.com/en-ca/store/products/pro-controller/"],
    names: ["nintendo switch pro controller", "nintendo switch pro controller black", "pro controller for nintendo switch"] },
  { src: gray, credit: "Owen1962 · 2017", file: "Nintendo_Switch_Joy-Con_Controllers.png",
    pages: ["https://www.amazon.ca/dp/B01N6QKT7H", "https://www.nintendo.com/us/store/products/joy-con-set-l-r-gray/", "https://www.nintendo.com/en-ca/store/products/joy-con-set-l-r-gray/"],
    names: ["joy-con (l)/(r) gray/gray", "joy-con (l/r) gray", "nintendo joy-con (l/r) gray", "nintendo joy-con, grey", "nintendo joy-con (l/r) grey", "nintendo joy-con, grey wii left and right edition"] },
]
const dishes = [
  { src: mcChicken, credit: "Evan-Amos · 2011", file: "McD-McChicken_(infobox).png",
    pages: ["https://www.mcdonalds.com/us/en-us/product/mcchicken.html"], names: ["mcchicken"] },
  { src: filet, credit: "Evan-Amos · 2011", file: "McDonald%27s_Filet-O-Fish_sandwich_(1).jpg",
    pages: ["https://www.mcdonalds.com/us/en-us/product/filet-o-fish.html"], names: ["filet-o-fish", "filet-o-fish sandwich"] },
  { src: quarter, credit: "Evan-Amos · 2011", file: "McDonald%27s_Quarter_Pounder_with_Cheese,_United_States.jpg",
    pages: ["https://www.mcdonalds.com/us/en-us/product/quarter-pounder-with-cheese.html"], names: ["quarter pounder with cheese"] },
]

export function photoFor(list: Shortlist, option: Shortlist["options"][number]) {
  const { page, link, from, price, facts } = option
  const name = option.name.replace(/[®™]/g, "").replace(/ [-–—] /g, " ").toLowerCase()
  const catalog = list.service === "amazon" ? products : dishes
  if (list.service === "doordash" && (list.currency !== "USD" || !/^mcdonald['’]s$/i.test(from ?? ""))) return
  const item = catalog.find(({ pages, names }) => pages.includes(page.url) && names.includes(name))
  if (!item || (link?.kind === "product" && !item.pages.includes(link.url))) return
  if (price && !item.pages.includes(price.url)) return
  if (facts.some(({ url }) => url && !item.pages.includes(url))) return
  return item
}
