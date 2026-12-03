import { View, Text, Button } from '@tarojs/components';
import './index.css';

export interface WorkItem {
  id: string;
  title: string;
  status: 'pending' | 'done';
  owner: string;
  priority: 'high' | 'normal';
}

export interface ItemCardProps {
  item: WorkItem;
  compact: boolean;
  readonlyMode: boolean;
  onSelect: (item: WorkItem) => void;
}

export default function ItemCard({ item, compact, readonlyMode, onSelect }: ItemCardProps) {
  const showActions = item.status === 'pending' && !readonlyMode;
  const statusLabel = item.status === 'pending' ? '待处理' : '已完成';

  return (
    <View
      className={compact ? 'item-card item-card--compact' : 'item-card'}
      data-testid={`item-card-${item.id}`}
      onClick={() => onSelect(item)}
    >
      <View className='item-card__header'>
        <Text className='item-card__title' data-testid={`item-title-${item.id}`}>
          {item.title}
        </Text>
        <Text
          className={`item-card__badge item-card__badge--${item.status}`}
          data-testid={`item-status-${item.id}`}
        >
          {statusLabel}
        </Text>
      </View>

      {!compact && (
        <View className='item-card__meta'>
          <Text className='item-card__owner'>负责人: {item.owner}</Text>
          <Text className='item-card__priority'>
            优先级: {item.priority === 'high' ? '高' : '普通'}
          </Text>
        </View>
      )}

      <View className='item-card__actions' data-testid={`item-actions-${item.id}`}>
        {showActions ? (
          <View className='item-card__btn-group'>
            <Button
              size='mini'
              className='btn-action-handle'
              data-testid={`btn-handle-${item.id}`}
              onClick={(e) => {
                e.stopPropagation();
              }}
            >
              去处理
            </Button>
            <Button
              size='mini'
              className='btn-action-remind'
              data-testid={`btn-remind-${item.id}`}
              onClick={(e) => {
                e.stopPropagation();
              }}
            >
              催办
            </Button>
          </View>
        ) : (
          <Text className='item-card__readonly' data-testid={`item-archived-${item.id}`}>
            {readonlyMode ? '只读模式已隐藏操作' : '已归档'}
          </Text>
        )}
      </View>
    </View>
  );
}
