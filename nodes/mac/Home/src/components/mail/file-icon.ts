import { File, FileImage, FileSpreadsheet, FileText, Presentation } from "lucide-react"

export const fileIcon = ({ name, mime }: { name: string; mime: string }) => mime.startsWith("image/") ? FileImage : /sheet|excel|csv/.test(mime) ? FileSpreadsheet : /presentation|powerpoint/.test(mime) ? Presentation : /pdf|word|document|text/.test(mime) || /\.(?:pdf|docx?|txt)$/i.test(name) ? FileText : File
