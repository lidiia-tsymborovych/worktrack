import { DefaultNamingStrategy, type NamingStrategyInterface } from 'typeorm';
import { hash, snakeCase } from 'typeorm/util/StringUtils';

/**
 * snake_case names for tables, columns and join tables. The same rules as the
 * `typeorm-naming-strategies` package that named the existing schema (it has
 * no TypeORM 1 release), and TypeORM 0.3's hashing of constraint and index
 * names, so every name in the migrations stays as it is.
 */
export class SnakeNamingStrategy
  extends DefaultNamingStrategy
  implements NamingStrategyInterface
{
  tableName(className: string, customName?: string): string {
    return customName || snakeCase(className);
  }

  columnName(
    propertyName: string,
    customName: string | undefined,
    embeddedPrefixes: string[],
  ): string {
    return (
      snakeCase(embeddedPrefixes.concat('').join('_')) +
      (customName || snakeCase(propertyName))
    );
  }

  relationName(propertyName: string): string {
    return snakeCase(propertyName);
  }

  joinColumnName(relationName: string, referencedColumnName: string): string {
    return snakeCase(`${relationName}_${referencedColumnName}`);
  }

  joinTableName(
    firstTableName: string,
    secondTableName: string,
    firstPropertyName: string,
  ): string {
    return snakeCase(
      `${firstTableName}_${firstPropertyName.replace(/\./g, '_')}_${secondTableName}`,
    );
  }

  joinTableColumnName(
    tableName: string,
    propertyName: string,
    columnName?: string,
  ): string {
    return snakeCase(`${tableName}_${columnName || propertyName}`);
  }

  classTableInheritanceParentColumnName(
    parentTableName: string,
    parentTableIdPropertyName: string,
  ): string {
    return snakeCase(`${parentTableName}_${parentTableIdPropertyName}`);
  }

  // 0.3 hashed the text after `encodeURIComponent`; 1.x hashes it raw, which
  // renames every check constraint (their expressions hold quotes and spaces).
  protected hash(input: string): string {
    return hash(encodeURIComponent(input));
  }

  eagerJoinRelationAlias(alias: string, propertyPath: string): string {
    return `${alias}__${propertyPath.replace('.', '_')}`;
  }
}
