const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escaped = new Map(Object.entries(entities));
const unescaped = new Map(Object.entries(entities).map(([character, entity]) => [entity, character]));

export function escapeXml(text: string): string {
	return text.replace(/[&<>"']/g, (character) => escaped.get(character) ?? character);
}

export function unescapeXml(text: string): string {
	return text.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => unescaped.get(entity) ?? entity);
}
