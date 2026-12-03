import { View, Text, Button } from '@tarojs/components';
import Taro, { useRouter } from '@tarojs/taro';
import './index.css';

export default function Detail() {
  const router = useRouter();
  const id = decodeURIComponent(router.params.id || '');
  const title = decodeURIComponent(router.params.title || '');
  const status = decodeURIComponent(router.params.status || '');

  const handleBack = () => {
    Taro.navigateBack();
  };

  return (
    <View className='detail-page'>
      <Text className='detail-page__heading'>工单详情</Text>
      <View className='detail-card'>
        <Text className='detail-card__row' data-testid='detail-id'>
          编号: {id}
        </Text>
        <Text className='detail-card__row' data-testid='detail-title'>
          标题: {title}
        </Text>
        <Text className='detail-card__row' data-testid='detail-status'>
          状态: {status === 'pending' ? '待处理' : '已完成'}
        </Text>
      </View>
      <Button className='btn-back' data-testid='btn-back' onClick={handleBack}>
        返回列表
      </Button>
    </View>
  );
}
